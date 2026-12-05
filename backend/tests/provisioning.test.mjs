import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { deleteApp, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import { createApp } from '../src/app.ts';
import { firebaseProvisioningStore, provisionUsers, registerProvisioning } from '../src/provisioning.ts';

test('single Asprak provisioning through the authenticated emulator API', {
  skip: !process.env.PPK_PROVISIONING_EMULATOR,
}, async (t) => {
  const projectId = 'demo-ppk-rules';
  const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST;
  assert.match(authHost ?? '', /^127\.0\.0\.1:\d+$/);
  assert.match(process.env.FIRESTORE_EMULATOR_HOST ?? '', /^127\.0\.0\.1:\d+$/);
  assert.equal(process.env.GCLOUD_PROJECT, projectId);
  const suffix = randomUUID().slice(0, 8);
  const app = initializeApp({ projectId }, suffix);
  const auth = getAuth(app);
  const db = getFirestore(app);
  t.after(() => deleteApp(app));
  const courseId = 'provision-course-' + suffix;
  const classId = 'provision-class-' + suffix;
  await db.doc('courses/' + courseId).set({ aktif: true });
  await db.doc('classes/' + classId).set({ aktif: true, praktikumId: courseId });
  const signIn = async (email, password) => {
    const response = await fetch('http://' + authHost + '/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=demo', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password, returnSecureToken: true }),
    });
    assert.equal(response.status, 200);
    return (await response.json()).idToken;
  };
  const password = randomUUID();
  async function fixture(role) {
    const email = role + '-' + suffix + '@example.test';
    const { uid } = await auth.createUser({ email, password });
    await db.doc('users/' + uid).set({ uid, email, role, ...(role === 'asprak' ? { nip: 'existing-' + suffix } : {}) });
    return { email, uid, token: await signIn(email, password) };
  }
  const [aslab, asprak, praktikan] = await Promise.all(['aslab', 'asprak', 'praktikan'].map(fixture));
  // The real middleware keeps its signed-token shape. Only this injected test adapter
  // exchanges a synthetic envelope for a token issued by the local Auth emulator.
  const emulatorTokens = new Map();
  const envelope = (token) => {
    const testToken = `fixture.${randomUUID()}.signature`;
    emulatorTokens.set(testToken, token);
    return testToken;
  };
  const identity = {
    async verifyIdToken(token) {
      const emulatorToken = emulatorTokens.get(token);
      return emulatorToken ? auth.verifyIdToken(emulatorToken, true) : null;
    },
    readUserProfile: async (uid) => (await db.doc('users/' + uid).get()).data(),
  };
  const server = createApp((router) => registerProvisioning(router, identity, firebaseProvisioningStore(auth, db), true))
    .listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => server.once('listening', resolve).once('error', reject));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const row = { rowId: 'single', role: 'asprak', nama: 'QA Asprak', email: 'new-' + suffix + '@example.test', nip: 'new-' + suffix };
  const post = (token, users) => fetch('http://127.0.0.1:' + server.address().port + '/api/admin/provisioning/users', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
    body: JSON.stringify({ courseId, classId, users }),
  });
  assert.equal((await post(aslab.token, [row])).status, 401);
  for (const actor of [asprak, praktikan]) {
    assert.equal((await post(envelope(actor.token), [row])).status, 403);
  }
  const aslabToken = envelope(aslab.token);
  const submit = async (...rows) => {
    const response = await post(aslabToken, rows);
    assert.equal(response.status, 200);
    return (await response.json()).results;
  };
  const [created] = await submit(row);
  assert.equal(created.outcome, 'created');
  const account = await auth.getUserByEmail(row.email);
  assert.equal(account.uid, created.uid);
  assert.equal(account.disabled, false);
  const profile = (await db.doc('users/' + created.uid).get()).data();
  assert.equal(profile.uid, account.uid);
  assert.equal(profile.role, 'asprak');
  assert.equal(profile.nip, row.nip);
  assert.deepEqual(await submit(row), [{ rowId: row.rowId, outcome: 'existing', uid: created.uid }]);
  const conflicts = await submit({ ...row, nip: 'different' }, { ...row, rowId: 'other', email: 'other-' + suffix + '@example.test' });
  assert.deepEqual(conflicts.map(({ outcome }) => outcome), ['conflict', 'conflict']);
  const [existing] = await submit({ ...row, email: asprak.email, nip: 'existing-' + suffix });
  assert.equal(existing.uid, asprak.uid);
  assert.equal(existing.outcome, 'existing');
  assert.equal((await auth.verifyIdToken(await signIn(asprak.email, password))).uid, asprak.uid);
  assert.equal((await auth.verifyIdToken(aslab.token, true)).uid, aslab.uid);
});

test('uses Auth UID, reports conflicting rows and resumes a partial creation', async () => {
  const row = { role: 'praktikan', rowId: 'a', nama: 'Test Account', email: 'TEST@example.test', nim: '1234' };
  const request = { courseId: 'course', labId: 'lab', users: [row, { ...row, rowId: 'b' }] };
  const actor = { uid: 'admin', role: 'aslab', managedCourseIds: ['course'] };
  let account;
  let profile;
  let writes = 0;
  let activations = 0;
  const adapter = {
    async validateScope() {},
    async findAccount() { return account; },
    async readProfile() { return profile; },
    async identityInUse() { return false; },
    async reserve() { return 'firebase-generated-uid'; },
    async createAccount(uid, input) { return account = { uid, email: input.email, disabled: true }; },
    async createProfile(_uid, input) {
      if (++writes === 1) throw new Error('interrupted');
      profile = input;
    },
    async enableAccount() {
      assert.ok(profile?.provisioningActivationPending);
      if (++activations === 1) throw new Error('temporary Auth outage');
      account.disabled = false;
    },
    async completeActivation() {
      if (!profile.provisioningActivationPending) return false;
      delete profile.provisioningActivationPending;
      return true;
    },
  };
  assert.deepEqual(await provisionUsers(actor, { ...request, users: [row] }, adapter),
    [{ rowId: 'a', outcome: 'error', code: 'ACCOUNT_CREATION_DISABLED' }]);
  assert.equal(account, undefined);
  const first = await provisionUsers(actor, request, adapter, true);
  assert.deepEqual(first.map((result) => result.outcome), ['error', 'conflict']);
  assert.equal(first[0].code, 'PROVISIONING_PROFILE_UNCONFIRMED');
  assert.equal(account.disabled, true);
  const incomplete = await provisionUsers(actor, { ...request, users: [row] }, adapter, true);
  assert.deepEqual(incomplete, [{ rowId: 'a', outcome: 'error', code: 'PROVISIONING_ACTIVATION_UNCONFIRMED' }]);
  assert.equal(account.disabled, true);
  assert.equal(profile.provisioningActivationPending, true);
  const retry = await provisionUsers(actor, { ...request, users: [row] }, adapter, true);
  assert.deepEqual(retry, [{ rowId: 'a', outcome: 'created', uid: 'firebase-generated-uid' }]);
  assert.equal(account.disabled, false);
  const existing = await provisionUsers(actor, { ...request, users: [row] }, adapter);
  assert.equal(existing[0].outcome, 'existing');
  const otherCourseRequest = { ...request, courseId: 'another-course', users: [row] };
  await assert.doesNotReject(async () => {
    const result = await provisionUsers({ ...actor, managedCourseIds: [] }, otherCourseRequest, {
      ...adapter,
      async validateScope(courseId, labId) {
        assert.equal(courseId, 'another-course');
        assert.equal(labId, request.labId);
      },
    });
    assert.deepEqual(result, [{ rowId: 'a', outcome: 'existing', uid: 'firebase-generated-uid' }]);
  });
  assert.equal((await provisionUsers(actor, { ...request, users: [{ ...row, nim: '5678' }] }, adapter, true))[0].outcome, 'conflict');
  account.disabled = true;
  assert.deepEqual(await provisionUsers(actor, { ...request, users: [row] }, adapter, true),
    [{ rowId: 'a', outcome: 'conflict', code: 'ACCOUNT_DISABLED' }]);
  assert.equal(account.disabled, true);
  await assert.rejects(provisionUsers(actor, request, { ...adapter, async validateScope() { return 'FORBIDDEN'; } }), { code: 'FORBIDDEN' });
  await assert.rejects(provisionUsers({ ...actor, role: 'asprak' }, request, adapter, true), { code: 'FORBIDDEN' });
});

test('validateScope rejection stops provisioning before any account lookup', async () => {
  const request = { courseId: 'outside', labId: 'unknown', users: [{ rowId: 'one' }] };
  const actor = { uid: 'admin', role: 'aslab', managedCourseIds: ['course'] };
  await assert.rejects(provisionUsers(actor, request, {
    async validateScope() { return 'FORBIDDEN'; },
    async findAccount() { assert.fail('unexpected account lookup'); },
  }), { code: 'FORBIDDEN' });
});

test('scope validation distinguishes scoped state and treats foreign resources as unavailable', async () => {
  const docs = new Map();
  const store = firebaseProvisioningStore({}, {
    doc(path) {
      return { async get() {
        const value = docs.get(path);
        return { exists: Boolean(value), get: (key) => value?.[key] };
      } };
    },
  });
  const validate = () => store.validateScope('course', 'lab', 'class');
  assert.equal(await validate(), 'COURSE_NOT_FOUND');
  docs.set('courses/course', { aktif: false });
  assert.equal(await validate(), 'COURSE_INACTIVE');
  docs.set('courses/course', { aktif: true });
  assert.equal(await validate(), 'LAB_UNAVAILABLE');
  docs.set('laboratories/lab', { aktif: false, courseId: 'outside' });
  assert.equal(await validate(), 'LAB_UNAVAILABLE');
  docs.set('laboratories/lab', { aktif: false, courseId: 'course' });
  assert.equal(await validate(), 'LAB_INACTIVE');
  docs.set('laboratories/lab', { aktif: true, courseId: 'course' });
  assert.equal(await store.validateScope('course', 'lab'), undefined);
  assert.equal(await validate(), 'CLASS_UNAVAILABLE');
  docs.set('classes/class', { praktikumId: 'outside', archived: true });
  assert.equal(await validate(), 'CLASS_UNAVAILABLE');
  docs.set('classes/class', { praktikumId: 'course', labId: 'old-lab' });
  assert.equal(await validate(), undefined);
  docs.set('classes/class', { praktikumId: 'course', aktif: false });
  assert.equal(await validate(), 'CLASS_INVALID');
  docs.set('classes/class', { praktikumId: 'course', archived: true });
  assert.equal(await validate(), 'CLASS_INVALID');
  docs.set('classes/class', { praktikumId: 'course', aktif: true });
  assert.equal(await validate(), undefined);
  assert.equal(await store.validateScope('course', undefined, 'class'), undefined);
});

test('existing accounts preserve their original UID, identity and disabled state', async () => {
  const account = { uid: 'original', email: 'student@example.test', disabled: false };
  const profile = { uid: account.uid, email: account.email, role: 'praktikan', nim: '0012' };
  const store = {
    async validateScope() {},
    async findAccount() { return account; },
    async readProfile() { return profile; },
    async identityInUse() { return false; },
    async reserve() { assert.fail('existing account must not be reserved'); },
    async enableAccount() { assert.fail('existing account must not be enabled'); },
  };
  const actor = { uid: 'admin', role: 'aslab', managedCourseIds: ['course'] };
  const row = { rowId: 'a', role: 'praktikan', email: account.email, nama: 'Test User', nim: '0012' };
  const run = (currentRow = row) => provisionUsers(actor, {
    courseId: 'course', labId: 'lab', users: [currentRow],
  }, store, true);
  assert.deepEqual(await run(), [{ rowId: 'a', outcome: 'existing', uid: 'original' }]);
  assert.deepEqual(await run({ ...row, nim: '12' }), [{ rowId: 'a', outcome: 'conflict', code: 'IDENTITY_MISMATCH' }]);
  assert.deepEqual(await run({ ...row, role: 'asprak', nip: '0012' }), [{ rowId: 'a', outcome: 'conflict', code: 'ROLE_MISMATCH' }]);
  account.disabled = true;
  assert.deepEqual(await run(), [{ rowId: 'a', outcome: 'conflict', code: 'ACCOUNT_DISABLED' }]);
  for (const missing of [undefined, '', '   ']) {
    profile.nim = missing;
    assert.deepEqual(await run(), [{ rowId: 'a', outcome: 'conflict', code: 'IDENTITY_REVIEW_REQUIRED' }]);
    assert.equal(profile.nim, missing);
    assert.equal(account.disabled, true);
  }
});

test('Firebase Auth receives a distinct random password while accounts start disabled', async () => {
  const passwords = new Set();
  const store = firebaseProvisioningStore({
    async createUser({ uid, email, displayName, disabled, password }) {
      assert.equal(disabled, true);
      assert.match(password, /^[A-Za-z0-9_-]{43}$/);
      passwords.add(password);
      return { uid, email, displayName, disabled };
    },
  }, {});
  for (const uid of ['first', 'second']) {
    const account = await store.createAccount(uid, { email: uid + '@example.test', nama: 'Fixture' });
    assert.equal(account.uid, uid);
    assert.equal('password' in account, false);
  }
  assert.equal(passwords.size, 2);
});
