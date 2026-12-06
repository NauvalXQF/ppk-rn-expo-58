import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { deleteApp, initializeApp } from 'firebase-admin/app';
import { getFirestore, Timestamp } from 'firebase-admin/firestore';
import { registerActivityNotifications } from '../src/activityNotifications.ts';
import { createApp } from '../src/app.ts';
import { registerAttendance, requireClassStaff } from '../src/attendance.ts';
import { paymentEventId } from '../src/paymentEvents.ts';

test('requireClassStaff authorizes aslab and active class-assigned asprak only', async () => {
  const docs = new Map([
    ['classAssignments/kelas-a_asprak-1', { classId: 'kelas-a', courseId: 'mk-1', uid: 'asprak-1', active: true }],
    ['classAssignments/kelas-b_asprak-1', { classId: 'kelas-b', courseId: 'mk-1', uid: 'asprak-1', active: false }],
    ['classAssignments/kelas-c_asprak-1', { classId: 'kelas-c', courseId: 'mk-other', uid: 'asprak-1', active: true }],
  ]);
  const db = { doc: (path) => ({ path }) };
  const tx = { get: async ({ path }) => ({ data: () => docs.get(path) }) };
  const activeClass = { praktikumId: 'mk-1', aktif: true, archived: false };
  const asprak = { uid: 'asprak-1', role: 'asprak', managedCourseIds: [], assignedClassIds: [], assignedLabIds: [] };
  const aslab = { uid: 'aslab-1', role: 'aslab', managedCourseIds: [], assignedClassIds: [], assignedLabIds: [] };
  const praktikan = { uid: 'mhs-1', role: 'praktikan', managedCourseIds: [], assignedClassIds: [], assignedLabIds: [] };

  await assert.doesNotReject(() => requireClassStaff(tx, db, aslab, 'kelas-b', activeClass));
  await assert.doesNotReject(() => requireClassStaff(tx, db, asprak, 'kelas-a', activeClass));
  await assert.rejects(() => requireClassStaff(tx, db, asprak, 'kelas-b', activeClass), { code: 'FORBIDDEN' });
  await assert.rejects(() => requireClassStaff(tx, db, asprak, 'kelas-c', activeClass), { code: 'FORBIDDEN' });
  await assert.rejects(() => requireClassStaff(tx, db, asprak, 'kelas-missing', activeClass), { code: 'FORBIDDEN' });
  await assert.rejects(() => requireClassStaff(tx, db, asprak, 'kelas-a', { ...activeClass, archived: true }), { code: 'FORBIDDEN' });
  await assert.rejects(() => requireClassStaff(tx, db, praktikan, 'kelas-a', activeClass), { code: 'FORBIDDEN' });
});

const port = Number(process.env.PPK_RULES_EMULATOR_PORT);
test('trusted practicum API preserves geofence, payment evidence, ownership and notification scope',
  { skip: !port && 'Set PPK_RULES_EMULATOR_PORT to the local Firestore emulator' }, async (t) => {
    const namespace = 'attendance-' + randomUUID();
    const app = initializeApp({ projectId: 'demo-ppk-rules' }, namespace);
    const db = getFirestore(app);
    db.settings({ host: `127.0.0.1:${port}`, ssl: false });
    const ids = Object.fromEntries(['ppkB', 'ppkD', 'labB', 'labD', 'course', 'oldSession', 'currentSession',
      'newSession', 'member', 'other', 'absent', 'staff', 'admin'].map((key) => [key, namespace + '-' + key]));
    const { ppkB, ppkD, labB, labD, course, oldSession, currentSession, newSession, member, other, absent, staff, admin } = ids;
    const start = Date.parse('2032-02-29T10:00:00+07:00');
    let now = start + 16 * 60_000;
    const laboratory = { aktif: true, courseId: course, latitude: -7.06, longitude: 110.45, radiusMeters: 35 };
    const session = { classId: ppkB, courseId: course, labId: labB, status: 'open', tanggal: '2032-02-29',
      jamMulai: '10:00', jamSelesai: '12:00', openedAt: Timestamp.fromMillis(start - 60_000),
      labCoordinates: { latitude: -7.05, longitude: 110.42 }, radiusMeters: 500, lateFineAmount: 12000, gracePeriodMinutes: 15 };
    const profiles = {
      [member]: { uid: member, role: 'praktikan' }, [other]: { uid: other, role: 'praktikan' },
      [absent]: { uid: absent, role: 'praktikan' }, [staff]: { uid: staff, role: 'asprak' }, [admin]: { uid: admin, role: 'aslab' },
    };
    const identity = { verifyIdToken: async (token) => ({ uid: token.split('.')[1] }), readUserProfile: async (uid) => profiles[uid] };
    const server = createApp((api) => {
      registerAttendance(api, identity, db, () => now);
      registerActivityNotifications(api, identity, db);
    }, ['http://localhost:8081']).listen(0, '127.0.0.1');
    t.after(async () => {
      await new Promise((resolve) => server.close(resolve));
      await db.terminate();
      await deleteApp(app);
    });
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + server.address().port + '/api';
    const request = (path, uid, body) => fetch(origin + '/practicum/' + path, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer fake.' + uid + '.test', 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const location = { latitude: -7.06, longitude: 110.45 };
    const fixtures = {
      ['classes/' + ppkB]: { praktikumId: course, nama: 'PPK B', labId: labB },
      ['classes/' + ppkD]: { praktikumId: course, nama: 'PPK D' },
      ['laboratories/' + labB]: laboratory,
      ['laboratories/' + labD]: laboratory,
      ['sessions/' + oldSession]: { ...session, labId: '' },
      ['sessions/' + currentSession]: { ...session, classId: ppkD, labId: labD },
      ['sessions/' + newSession]: { ...session, classId: ppkD, labId: labD },
      ['classMembers/' + ppkB + '_' + member]: { classId: ppkB, uid: member, active: true },
      ['classMembers/' + ppkB + '_' + other]: { classId: ppkB, uid: other, active: true },
      ['classMembers/' + ppkD + '_' + absent]: { classId: ppkD, uid: absent, active: false },
      ['classMembers/' + namespace + '-legacy']: { classId: ppkB, uid: absent, active: true },
      ['classAssignments/' + ppkB + '_' + staff]: { classId: ppkB, courseId: course, uid: staff, active: true },
    };
    const seed = db.batch();
    for (const [path, data] of Object.entries(fixtures)) seed.set(db.doc(path), data);
    await seed.commit();

    await t.test('A-02 uses master radius and server grace, rejects forged claims, invalid membership and duplicates', async () => {
      assert.equal((await request('attendance', member, {
        sessionId: oldSession, ...location, latitude: -7.0585, distanceMeters: 0, geofenceStatus: 'in_radius',
      })).status, 403);
      assert.equal((await request('attendance', staff, { sessionId: oldSession, ...location })).status, 403);
      assert.equal((await request('attendance', absent, { sessionId: oldSession, ...location })).status, 403);
      assert.equal((await request('attendance', member, { sessionId: oldSession, ...location, catatan: 'a'.repeat(121) })).status, 400);
      const post = await request('attendance', member, {
        sessionId: oldSession, ...location, distanceMeters: 10000, lateStatus: 'on_time', waktuPresensi: '2000-01-01', catatan: 'a'.repeat(120),
      });
      assert.equal(post.status, 201);
      const result = await post.json();
      assert.equal(result.distanceMeters, 0);
      assert.equal(result.lateStatus, 'late');
      assert.equal(result.lateMinutes, 1);
      const fine = (await db.doc('fines/' + result.fineId).get()).data();
      assert.deepEqual([fine.amount, fine.labId, fine.uid, fine.attendanceId],
        [12000, labB, member, `sessions/${oldSession}/attendances/${member}`]);
      const event = paymentEventId('fine_created', result.fineId);
      assert.equal((await db.doc('notificationOutbox/' + event).get()).data().recipientUid, member);
      const saved = (await db.doc(fine.attendanceId).get()).data();
      assert.ok(saved.recordedAt instanceof Timestamp);
      assert.equal(saved.catatan.length, 120);
      assert.equal((await request('attendance', member, { sessionId: oldSession, ...location })).status, 409);
      now = start + 15 * 60_000;
      const onTime = await request('attendance', other, { sessionId: oldSession, ...location });
      assert.equal(onTime.status, 201);
      assert.equal((await onTime.json()).lateStatus, 'on_time');
      assert.equal((await db.doc(`fines/${oldSession}_${other}`).get()).exists, false);
    });

    await t.test('A-06 activity jobs use current roster and active lab scope without client-selected recipients', async () => {
      const event = { type: 'session_opened', sessionId: oldSession, recipientUid: absent, title: 'untrusted' };
      assert.equal((await request('activity-notifications', member, event)).status, 403);
      assert.equal((await request('activity-notifications', staff, { ...event, sessionId: currentSession })).status, 403);
      const response = await request('activity-notifications', staff, event);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { queued: 2 });
      assert.deepEqual(await (await request('activity-notifications', staff, event)).json(), { queued: 0 });
      const recipientRecords = await db.collection('notifications').where('recipientUid', '==', member).get();
      assert.equal(recipientRecords.docs.some((record) => record.get('classId') === ppkB && record.get('labId') === labB
        && record.get('type') === 'session_opened' && record.get('status') === 'queued' && record.get('title') !== 'untrusted'), true);
      const scheduleId = namespace + '-schedule';
      await db.doc('schedules/' + scheduleId).set({ classId: ppkB, labId: labB, courseId: course });
      const scheduleChange = { type: 'schedule_changed', scheduleId };
      assert.deepEqual(await (await request('activity-notifications', staff, scheduleChange)).json(), { queued: 2 });
      assert.deepEqual(await (await request('activity-notifications', staff, scheduleChange)).json(), { queued: 0 });
      const requestId = oldSession + '_' + member;
      await db.doc('leaveRequests/' + requestId).set({ sessionId: oldSession, classId: ppkB, uid: member,
        status: 'rejected', reviewedAt: Timestamp.now(), reviewedBy: staff });
      const leaveEvent = { type: 'leave_decided', requestId, recipientUid: other };
      assert.equal((await request('activity-notifications', admin, leaveEvent)).status, 403);
      assert.deepEqual(await (await request('activity-notifications', staff, leaveEvent)).json(), { queued: 1 });
      assert.deepEqual(await (await request('activity-notifications', staff, leaveEvent)).json(), { queued: 0 });
      const otherInbox = await (await request('notification-inbox', other)).json();
      assert.equal(otherInbox.some((item) => item.type === 'leave_decided'), false);
      assert.deepEqual(await (await request('notification-inbox', absent)).json(), []);
      await db.doc('classAssignments/' + ppkB + '_' + staff).update({ active: false });
      assert.equal((await request('activity-notifications', staff, event)).status, 403);
      assert.equal((await request('activity-notifications', admin, event)).status, 200);
    });

    await t.test('A-07 attendance history retains an owned archived session after class transfer', async () => {
      await db.doc('classMembers/' + ppkB + '_' + member).update({ active: false });
      await db.doc('classMembers/' + ppkD + '_' + member).set({ classId: ppkD, uid: member, active: true });
      await db.doc('sessions/' + oldSession).update({ archived: true, status: 'closed' });
      assert.equal((await request('attendance', member, { sessionId: oldSession, ...location })).status, 409);
      assert.equal((await request('attendance', absent, { sessionId: currentSession, ...location })).status, 403);
      assert.equal((await request('attendance', member, { sessionId: currentSession, ...location })).status, 201);
      const rows = await (await request('attendance-history', member)).json();
      assert.deepEqual(rows.map((row) => [row.className, row.archived]).sort(), [['PPK B', true], ['PPK D', false]]);
      assert.ok(rows.every((row) => row.presensi.praktikanId === member));
      assert.deepEqual(await (await request('attendance-history', absent)).json(), []);
      assert.equal((await request('attendance-history', staff)).status, 403);
    });
  });
