import { randomUUID } from 'node:crypto';
import { FieldValue, Timestamp, type DocumentReference, type Firestore } from 'firebase-admin/firestore';
import { object } from './provisioning.ts';

const interval = 15_000;
const receiptDelay = 15 * 60_000;
const deliveryLease = 2 * 60_000;
const recentEnough = 23 * 60 * 60_000;
const maxAttempts = 4;
const pushEndpoint = 'https://exp.host/--/api/v2/push/';
type Receipt = { id: string; deviceId: string; deviceUpdatedAt?: Timestamp };
type AuditStatus = 'queued' | 'submitted' | 'accepted' | 'provider_accepted' | 'failed' | 'unverified';
type Job = {
  recipientUid: string; title: string; body: string; data: Record<string, string>;
  state: 'queued' | 'preparing' | 'sending' | 'receipt' | 'checking' | 'done';
  lease: string; attempts?: number; startedAt?: number; receipts?: Receipt[]; delivered?: boolean;
  remainingDeviceIds?: string[];
  uncertain?: boolean;
};
type ExpoResult = { status?: string; id?: string; details?: { error?: string } };

export function expoTransport(fetchFn = fetch, accessToken?: string) {
  return async (path: 'send' | 'getReceipts', data: unknown) => {
    const response = await fetchFn(pushEndpoint + path, { method: 'POST', redirect: 'error',
      signal: AbortSignal.timeout(6500), headers: { 'Content-Type': 'application/json',
        ...(accessToken ? { Authorization: 'Bearer ' + accessToken } : {}) }, body: JSON.stringify(data) });
    if (response.status === 429) return { limited: true as const };
    if (!response.ok) throw new Error('Expo Push request failed.');
    return { limited: false as const, data: object(await response.json()).data };
  };
}

export function notificationWorker(db: Firestore, send = expoTransport()) {
  let running: Promise<void> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;

  async function claim(ref: DocumentReference) {
    return db.runTransaction(async (tx) => {
      const job = (await tx.get(ref)).data();
      if (!job || job.state === 'done' || job.nextAt?.toMillis() > Date.now()) return;
      if (job.state === 'sending') {
        // A stopped process may have dispatched already. Check known receipts without replaying.
        if (job.receipts?.length) {
          tx.update(ref, { state: 'receipt', lease: randomUUID(), uncertain: true, nextAt: Timestamp.now() });
          tx.update(db.doc('notifications/' + ref.id), { status: 'accepted', deliveryUncertain: true });
          return;
        }
        tx.update(ref, { state: 'done', uncertain: true, nextAt: FieldValue.delete() });
        tx.update(db.doc('notifications/' + ref.id), { status: 'unverified', deliveryUncertain: true });
        return;
      }
      const lease = randomUUID();
      const state = job.state === 'queued' || job.state === 'preparing' ? 'preparing' : 'checking';
      tx.update(ref, { state, lease, nextAt: Timestamp.fromMillis(Date.now() + deliveryLease) });
      return { ...job, state, lease } as Job;
    });
  }

  async function finish(ref: DocumentReference, job: Job, change: Record<string, unknown>,
    status?: AuditStatus) {
    return db.runTransaction(async (tx) => {
      const current = (await tx.get(ref)).data();
      if (!current || current.lease !== job.lease || current.state === 'done') return false;
      tx.update(ref, change);
      if (status) tx.update(db.doc('notifications/' + ref.id), {
        status, ...(change.uncertain ? { deliveryUncertain: true } : {}),
      });
      return true;
    });
  }

  async function removeUnregisteredDevice(uid: string, receipt: Omit<Receipt, 'id'>) {
    if (!receipt.deviceUpdatedAt) return; // An old receipt cannot identify the rejected registration revision.
    try {
      await db.doc('users/' + uid + '/devices/' + receipt.deviceId).delete({ lastUpdateTime: receipt.deviceUpdatedAt });
    } catch (error) {
      if (object(error).code !== 9) console.error('Could not remove unregistered push token.');
    }
  }

  async function deliver(ref: DocumentReference, job: Job) {
    const devices = db.collection('users/' + job.recipientUid + '/devices');
    let snapshot;
    try {
      const { type, classId } = job.data;
      if (type === 'session_opened' || type === 'schedule_changed') {
        const member = classId && (await db.collection('classMembers').doc(classId + '_' + job.recipientUid).get()).data();
        if (!member || member.active !== true || member.uid !== job.recipientUid || member.classId !== classId) {
          if (job.receipts?.length) await finish(ref, job, { state: 'receipt', nextAt: Timestamp.now() }, 'accepted');
          else await finish(ref, job, { state: 'done', nextAt: FieldValue.delete() }, job.uncertain ? 'unverified' : 'failed');
          return;
        }
      }
      snapshot = await devices.get();
    }
    catch {
      const attempts = (job.attempts ?? 0) + 1;
      if (attempts < maxAttempts) await finish(ref, job, { state: 'queued', attempts,
        nextAt: Timestamp.fromMillis(Date.now() + attempts * interval) }, job.receipts?.length ? 'accepted' : 'queued');
      else if (job.receipts?.length) await finish(ref, job, { state: 'receipt', nextAt: Timestamp.now() });
      else await finish(ref, job, { state: 'done', nextAt: FieldValue.delete() }, 'failed');
      return;
    }
    const remaining = job.remainingDeviceIds && new Set(job.remainingDeviceIds);
    const tokens = snapshot.docs.flatMap((doc) => {
      const token = doc.get('token');
      return (!remaining || remaining.has(doc.id)) && typeof token === 'string' && /^(?:ExpoPushToken|ExponentPushToken)\[[a-zA-Z0-9_-]+\]$/.test(token)
        ? [{ id: doc.id, token, deviceUpdatedAt: doc.updateTime }] : [];
    });
    const unique = [...new Map(tokens.map((entry) => [entry.token, entry])).values()];
    const receipts: Receipt[] = [...(job.receipts ?? [])];
    const startedAt = job.startedAt ?? Date.now();
    let uncertain = job.uncertain === true;
    let offset = 0;
    let rateLimited = false;
    while (offset < unique.length) {
      const chunk = unique.slice(offset, offset + 100);
      if (!await finish(ref, job, { state: 'sending', startedAt,
        nextAt: Timestamp.fromMillis(Date.now() + deliveryLease) }, receipts.length ? 'accepted' : 'submitted')) return;
      try {
        const response = await send('send', chunk.map(({ token }) => ({
          to: token, title: job.title, body: job.body, data: job.data,
          channelId: 'praktikum-events', sound: 'default',
        })));
        if (response.limited) { rateLimited = true; break; }
        if (!Array.isArray(response.data) || response.data.length !== chunk.length) uncertain = true;
        else {
          const tickets = response.data as ExpoResult[];
          for (const [index, ticket] of tickets.entries()) {
            const { id: deviceId, deviceUpdatedAt } = chunk[index];
            const device = { deviceId, ...(deviceUpdatedAt ? { deviceUpdatedAt } : {}) };
            if (ticket?.status === 'ok' && typeof ticket.id === 'string') receipts.push({ id: ticket.id, ...device });
            else if (ticket?.details?.error === 'DeviceNotRegistered') await removeUnregisteredDevice(job.recipientUid, device);
            else if (ticket?.status !== 'error') uncertain = true;
          }
        }
      } catch { uncertain = true; }
      offset += chunk.length;
      if (!await finish(ref, job, { receipts: [...receipts], uncertain }, receipts.length ? 'accepted' : undefined)) return;
    }
    const attempts = (job.attempts ?? 0) + 1;
    if (rateLimited && attempts < maxAttempts) {
      await finish(ref, job, { state: 'queued', attempts, receipts, uncertain, startedAt,
        remainingDeviceIds: unique.slice(offset).map((entry) => entry.id),
        nextAt: Timestamp.fromMillis(Date.now() + attempts * interval) }, receipts.length ? 'accepted' : 'queued');
    } else if (receipts.length) {
      await finish(ref, job, { state: 'receipt', receipts, uncertain, startedAt,
        nextAt: Timestamp.fromMillis(Date.now() + receiptDelay) }, 'accepted');
    } else {
      await finish(ref, job, { state: 'done', uncertain, nextAt: FieldValue.delete() }, uncertain ? 'unverified' : 'failed');
    }
  }

  async function check(ref: DocumentReference, job: Job) {
    const receipts = job.receipts ?? [];
    if (Date.now() - (job.startedAt ?? 0) > recentEnough || !receipts.length) {
      const uncertain = job.uncertain === true || receipts.length > 0;
      await finish(ref, job, { state: 'done', uncertain, nextAt: FieldValue.delete() },
        job.delivered ? 'provider_accepted' : uncertain ? 'unverified' : 'failed');
      return;
    }
    let delivered = job.delivered === true;
    let unresolved = receipts;
    try {
      const response = await send('getReceipts', { ids: receipts.map((receipt) => receipt.id) });
      if (!response.limited) {
        const results = object(response.data) as Record<string, ExpoResult>;
        unresolved = [];
        for (const receipt of receipts) {
          const result = results[receipt.id];
          if (!result) { unresolved.push(receipt); continue; }
          if (result.status !== 'ok' && result.status !== 'error') { unresolved.push(receipt); continue; }
          if (result.status === 'ok') delivered = true;
          if (result.details?.error === 'DeviceNotRegistered') {
            await removeUnregisteredDevice(job.recipientUid, receipt);
          }
        }
      }
    } catch { unresolved = receipts; }
    if (unresolved.length) await finish(ref, job, { state: 'receipt', delivered, receipts: unresolved,
      nextAt: Timestamp.fromMillis(Date.now() + receiptDelay) }, delivered ? 'provider_accepted' : undefined);
    else await finish(ref, job, { state: 'done', delivered, nextAt: FieldValue.delete() },
      delivered ? 'provider_accepted' : job.uncertain ? 'unverified' : 'failed');
  }

  async function tick() {
    const due = await db.collection('notificationOutbox').where('nextAt', '<=', Timestamp.now()).limit(5).get();
    for (const candidate of due.docs) {
      const job = await claim(candidate.ref);
      if (job?.state === 'preparing') await deliver(candidate.ref, job);
      if (job?.state === 'checking') await check(candidate.ref, job);
    }
  }
  function poll() {
    if (!running) running = tick().catch(() => console.error('Payment notification worker tick failed.'))
      .finally(() => { running = undefined; });
    return running;
  }
  return {
    poll,
    start() {
      if (timer) return;
      timer = setInterval(() => void poll(), interval);
      timer.unref();
    },
    async stop() {
      clearInterval(timer);
      timer = undefined;
      await running;
    },
  };
}
