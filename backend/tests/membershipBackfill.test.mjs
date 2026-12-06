import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { deleteApp, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';

const { parseArgs, runBackfill } = createRequire(import.meta.url)('../../scripts/backfill-membership-coordination.cjs');
const project = 'demo-ppk-migration';
const marker = 'membershipCoordinationConfig/rollout';
const pointer = 'membershipCoordination/learner/courses/course';
const original = {
  'users/learner': { uid: 'learner', role: 'praktikan' },
  'classes/a': { praktikumId: 'course', aktif: true },
  'courses/course': { aktif: true },
  'classMembers/a_learner': { classId: 'a', uid: 'learner', active: true },
};

function fixture(initial = original) {
  const documents = new Map(Object.entries(initial));
  const transactions = [];
  const ref = (path) => ({ path, id: path.split('/').pop() });
  const read = (path) => ({
    id: ref(path).id, ref: ref(path), exists: documents.has(path),
    get: (key) => documents.get(path)?.[key], data: () => documents.get(path),
  });
  const query = (selects) => ({
    selects,
    where: (field, _operator, value) => query((path, data) => selects(path, data) && data[field] === value),
    select: () => query(selects),
  });
  const db = {
    doc: ref,
    collection: (name) => query((path) => path.split('/').length === 2 && path.startsWith(name + '/')),
    collectionGroup: (name) => query((path) => path.split('/').at(-2) === name),
    async runTransaction(work, { readOnly } = {}) {
      transactions.push({ readOnly: Boolean(readOnly) });
      const pending = [];
      const result = await work({
        async get(target) {
          if (target.path) return read(target.path);
          return { docs: [...documents].filter(([path, data]) => target.selects(path, data)).map(([path]) => read(path)) };
        },
        async getAll(...targets) {
          targets.pop(); // ReadOptions with the production projection.
          return targets.map(({ path }) => read(path));
        },
        create(target, data) {
          assert.equal(Boolean(readOnly), false);
          assert.equal(documents.has(target.path), false);
          pending.push([target.path, data]);
        },
      });
      for (const [path, data] of pending) documents.set(path, data);
      return result;
    },
  };
  return { db, documents, transactions };
}

const dry = { project };
const apply = (expectSnapshot) => ({ project, apply: true, confirmProject: project, expectSnapshot, writersFrozen: true });

test('dry-run is read-only; confirmed apply is create-only and a fresh rerun is a no-op', async () => {
  const { db, documents, transactions } = fixture();
  const plan = await runBackfill(db, parseArgs(['--project', project]));
  assert.equal(plan.outcome, 'dry-run');
  assert.equal(transactions[0].readOnly, true);
  assert.equal(documents.size, 4);
  assert.deepEqual(plan.writes, [{ path: pointer, data: { memberId: 'a_learner', classId: 'a' } }]);
  assert.equal((await runBackfill(db, apply(plan.snapshotHash))).outcome, 'applied');
  assert.deepEqual(documents.get(pointer), plan.writes[0].data);
  assert.equal(documents.has(marker), false);
  for (const [path, value] of Object.entries(original)) assert.deepEqual(documents.get(path), value);
  assert.equal((await runBackfill(db, apply(plan.snapshotHash))).blockers[0].reason, 'stale-snapshot');
  const fresh = await runBackfill(db, dry);
  assert.deepEqual(fresh.writes, []);
  assert.equal((await runBackfill(db, apply(fresh.snapshotHash))).outcome, 'no-op');
});

test('apply checks confirmation before touching the datastore', async () => {
  assert.throws(() => parseArgs(['--project', project, '--apply']), /matching --confirm-project/);
  assert.throws(() => parseArgs(['--project', project, '--apply', '--confirm-project', 'ppk-reactnative']), /matching/);
  await assert.rejects(runBackfill({}, { project, apply: true, confirmProject: project, expectSnapshot: '0'.repeat(64) }), /writers-frozen/);
});

test('role changes, duplicate active memberships, legacy IDs and conflicting pointers block all writes', async () => {
  const scenarios = [
    [{ 'users/learner': { uid: 'learner', role: 'asprak' } }, 'invalid-praktikan-profile'],
    [{ 'classes/b': original['classes/a'], 'classMembers/b_learner': { classId: 'b', uid: 'learner', active: true } }, 'multiple-active-memberships'],
    [{ 'classMembers/a_learner': { active: false }, 'classMembers/legacy': original['classMembers/a_learner'] }, 'noncanonical-membership'],
    [{ [pointer]: { classId: 'b', memberId: 'b_learner' } }, 'coordinate-mismatch'],
    [{ [marker]: { ready: true } }, 'rollout-marker-active'],
    [{ 'courses/course': { aktif: false } }, 'inactive-or-missing-class-or-course'],
  ];
  for (const [extra, reason] of scenarios) {
    const initial = { ...original, ...extra };
    const { db, documents } = fixture(initial);
    const plan = await runBackfill(db, dry);
    assert.equal(plan.outcome, 'blocked');
    assert.ok(plan.blockers.some((issue) => issue.reason === reason), reason);
    assert.deepEqual(plan.writes, []);
    assert.equal((await runBackfill(db, apply(plan.snapshotHash))).outcome, 'blocked');
    assert.deepEqual(Object.fromEntries(documents), initial);
  }
});

test('apply rejects a stale snapshot even after an otherwise valid enrollment change', async () => {
  const { db, documents } = fixture();
  const first = await runBackfill(db, dry);
  documents.set('classMembers/a_learner', { ...original['classMembers/a_learner'], active: false });
  const result = await runBackfill(db, apply(first.snapshotHash));
  assert.deepEqual(result.blockers, [{ reason: 'stale-snapshot' }]);
  assert.equal(documents.has(pointer), false);
});

const port = Number(process.env.PPK_RULES_EMULATOR_PORT);
test('Admin SDK transaction projects emulator data and atomically creates the expected pointer', { skip: !port }, async (t) => {
  const app = initializeApp({ projectId: project }, 'migration-test');
  const db = getFirestore(app);
  db.settings({ host: `127.0.0.1:${port}`, ssl: false });
  t.after(() => deleteApp(app));
  const batch = db.batch();
  for (const [path, value] of Object.entries(original)) batch.set(db.doc(path), value);
  await batch.commit();
  const plan = await runBackfill(db, dry);
  assert.equal(plan.outcome, 'dry-run');
  assert.equal(plan.writes.length, 1);
  assert.equal((await db.doc(pointer).get()).exists, false);
  assert.equal((await runBackfill(db, apply(plan.snapshotHash))).outcome, 'applied');
  assert.deepEqual((await db.doc(pointer).get()).data(), plan.writes[0].data);
  const fresh = await runBackfill(db, dry);
  assert.equal((await runBackfill(db, apply(fresh.snapshotHash))).outcome, 'no-op');
});
