import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { deleteApp, initializeApp } from 'firebase-admin/app';
import { getFirestore, Timestamp } from 'firebase-admin/firestore';
import { notificationWorker } from '../src/notificationWorker.ts';

const port = Number(process.env.PPK_RULES_EMULATOR_PORT);
test('emulator enforces worker claim, current membership and device revision', { skip: !port }, async (t) => {
  const suffix = randomUUID();
  const app = initializeApp({ projectId: 'demo-ppk-worker' }, suffix);
  const db = getFirestore(app);
  db.settings({ host: '127.0.0.1:' + port, ssl: false });
  t.after(() => deleteApp(app));
  const uid = 'learner-' + suffix;
  const classId = 'class-' + suffix;
  const device = db.doc('users/' + uid + '/devices/device');
  const member = db.doc('classMembers/' + classId + '_' + uid);
  const job = db.doc('notificationOutbox/job-' + suffix);
  const audit = db.doc('notifications/' + job.id);
  const payload = { recipientUid: uid, title: 'QA', body: 'QA', data: { type: 'session_opened', classId } };
  await device.set({ token: 'ExpoPushToken[synthetic-device]' });
  await member.set({ classId, uid, active: true });
  await audit.set({ ...payload, status: 'queued' });
  await job.set({ ...payload, state: 'queued', nextAt: Timestamp.now() });
  let count = 0;
  const send = async (path) => {
    if (path === 'send') {
      count++;
      return { limited: false, data: [{ status: 'ok', id: 'ticket' }] };
    }
    return { limited: false, data: { ticket: { status: 'error', details: { error: 'DeviceNotRegistered' } } } };
  };
  const worker = notificationWorker(db, send);
  await Promise.all([worker.poll(), notificationWorker(db, send).poll()]);
  assert.equal(count, 1);
  assert.equal((await audit.get()).get('status'), 'accepted');
  await device.update({ lastActiveAt: Timestamp.now() });
  await job.update({ nextAt: Timestamp.now() });
  await worker.poll();
  assert.equal((await audit.get()).get('status'), 'failed');
  assert.equal((await device.get()).exists, true);
  await member.update({ active: false });
  await job.set({ ...payload, state: 'queued', nextAt: Timestamp.now() });
  await worker.poll();
  assert.equal(count, 1);
  assert.equal((await job.get()).get('state'), 'done');
});

function fixture(deviceCount = 1, readFails = false, removeDevice = async () => {}) {
  const event = 'payment_success_fixture';
  const now = { toMillis: () => 0 };
  let job = { state: 'queued', nextAt: now, recipientUid: 'learner', title: 'Done', body: '',
    data: { notificationId: event } };
  let auditStatus = 'queued';
  const ref = { id: event };
  let writes = Promise.resolve();
  const db = {
    doc(path) { return { path, delete: removeDevice }; },
    collection(path) {
      if (path === 'notificationOutbox') return {
        where: () => ({ limit: () => ({ get: async () => ({ docs: [{ ref }] }) }) }),
      };
      assert.equal(path, 'users/learner/devices');
      return { get: async () => {
        if (readFails) { readFails = false; throw new Error('transient registry read'); }
        return { docs: Array.from({ length: deviceCount }, (_, i) => ({
          id: 'device-' + i, get: () => 'ExpoPushToken[synthetic-' + i + ']', updateTime: Timestamp.fromMillis(1000),
        })) };
      } };
    },
    runTransaction(fn) {
      const next = writes.then(() => fn({
        get: async () => ({ data: () => job }),
        update(target, patch) {
          if (target === ref) job = { ...job, ...patch };
          else auditStatus = patch.status;
        },
      }));
      writes = next.catch(() => {});
      return next;
    },
  };
  return { db, event, job: () => job, ready: () => { job.nextAt = now; }, audit: () => auditStatus };
}

test('two workers claim one push, retain its audit ID and process the receipt', async () => {
  const { db, event, job, ready, audit } = fixture();
  let pushes = 0;
  const send = async (path, body) => {
    if (path === 'send') {
      pushes++;
      assert.equal(body[0].data.notificationId, event);
      return { limited: false, data: [{ status: 'ok', id: 'ticket-fixture' }] };
    }
    assert.deepEqual(body, { ids: ['ticket-fixture'] });
    return { limited: false, data: { 'ticket-fixture': { status: 'ok' } } };
  };
  const first = notificationWorker(db, send);
  const second = notificationWorker(db, send);
  await Promise.all([first.poll(), second.poll()]);
  assert.equal(pushes, 1);
  assert.equal(job().state, 'receipt');
  assert.equal(audit(), 'accepted');
  ready();
  await second.poll();
  assert.equal(job().state, 'done');
  assert.equal(audit(), 'provider_accepted');
});

test('a rejected device cleanup does not retry processed receipts or report false success', async (t) => {
  let deletions = 0;
  const { db, job, ready, audit } = fixture(1, false, async ({ lastUpdateTime }) => {
    assert.equal(lastUpdateTime.toMillis(), 1000);
    deletions++;
    throw new Error('sensitive synthetic failure');
  });
  const log = t.mock.method(console, 'error', () => {});
  let calls = 0;
  const worker = notificationWorker(db, async (path) => {
    calls++;
    return path === 'send'
      ? { limited: false, data: [{ status: 'ok', id: 'ticket' }] }
      : { limited: false, data: { ticket: { status: 'error', details: { error: 'DeviceNotRegistered' } } } };
  });
  await worker.poll();
  ready();
  await worker.poll();
  assert.equal(deletions, 1);
  assert.equal(job().state, 'done');
  assert.equal(audit(), 'failed');
  assert.deepEqual(log.mock.calls[0].arguments, ['Could not remove unregistered push token.']);
  await notificationWorker(db, async () => { calls++; }).poll();
  assert.equal(calls, 2);
});

test('an unknown outcome is unverified and never resubmitted', async () => {
  const { db, job, ready, audit } = fixture();
  let submissions = 0;
  const transport = async () => { submissions++; throw new Error('connection closed after send'); };
  await notificationWorker(db, transport).poll();
  assert.equal(job().state, 'done');
  assert.equal(audit(), 'unverified');
  ready();
  await notificationWorker(db, transport).poll();
  assert.equal(submissions, 1);
});

test('lease recovery retains checkpointed tickets and prevents a stale sender from writing', async () => {
  const { db, job, ready, audit } = fixture(101);
  let started;
  let complete;
  const secondStarted = new Promise((resolve) => { started = resolve; });
  const secondResponse = new Promise((resolve) => { complete = resolve; });
  let sends = 0;
  const pending = notificationWorker(db, async () => {
    if (++sends === 1) return { limited: false, data: Array.from({ length: 100 }, (_, i) => ({ status: 'ok', id: 'ticket-' + i })) };
    started();
    return secondResponse;
  }).poll();
  await secondStarted;
  assert.equal(job().receipts.length, 100);
  assert.equal(audit(), 'accepted');
  ready();
  const recovered = notificationWorker(db, async (path, payload) => {
    assert.equal(path, 'getReceipts');
    return { limited: false, data: Object.fromEntries(payload.ids.map((id) => [id, { status: 'ok' }])) };
  });
  await recovered.poll();
  complete({ limited: false, data: [{ status: 'ok', id: 'too-late' }] });
  await pending;
  assert.equal(job().state, 'receipt');
  assert.equal(job().receipts.length, 100);
  ready();
  await recovered.poll();
  assert.equal(audit(), 'provider_accepted');
  assert.equal(sends, 2);
});

test('a registry read failure does not discard a job that never reached Expo', async () => {
  const { db, job, ready } = fixture(1, true);
  let pushes = 0;
  const worker = notificationWorker(db, async () => {
    pushes++;
    return { limited: false, data: [{ status: 'ok', id: 'ticket' }] };
  });
  await worker.poll();
  assert.equal(job().state, 'queued');
  assert.equal(pushes, 0);
  ready();
  await worker.poll();
  assert.equal(job().state, 'receipt');
  assert.equal(pushes, 1);
});

test('429 after an accepted chunk retries only devices that were not accepted', async () => {
  const { db, job, ready } = fixture(101);
  const batches = [];
  const worker = notificationWorker(db, async (_path, body) => {
    batches.push(body.map((item) => item.to));
    if (batches.length === 2) return { limited: true };
    return { limited: false, data: body.map((item) => ({ status: 'ok', id: item.to })) };
  });
  await worker.poll();
  assert.deepEqual(job().remainingDeviceIds, ['device-100']);
  assert.equal(job().receipts.length, 100);
  ready();
  await worker.poll();
  assert.deepEqual(batches.map((chunk) => chunk.length), [100, 1, 1]);
  assert.deepEqual(batches[2], batches[1]);
  assert.equal(job().receipts.length, 101);
});
