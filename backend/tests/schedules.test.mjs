import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { deleteApp, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { Timestamp } from 'firebase-admin/firestore';
import { createApp } from '../src/app.ts';
import { auditScheduleRecords, registerSchedules } from '../src/schedules.ts';
import { days, overlapDay, readInterval, weeklySlot } from '../src/scheduleIntervals.ts';

test('schedule audit reports verified legacy links, active overlaps and unresolved rooms', () => {
  const cls = new Map([['a', { labId: 'lab', praktikumId: 'course' }], ['b', { praktikumId: 'course' }]]);
  const labs = new Map([['lab', { courseId: 'course', nama: 'Lab' }]]);
  const schedule = { classId: 'a', hari: 'Rabu', jamMulai: '10:00', jamSelesai: '11:00' };
  const report = auditScheduleRecords(new Map([
    ['legacy', schedule],
    ['canonical', { ...schedule, labId: 'lab', hari: ' RABU ' }],
    ['archived', { ...schedule, archived: true }],
    ['name-only', { ...schedule, classId: 'b', ruang: 'Lab' }],
  ]), cls, labs);
  assert.deepEqual(report, {
    activeCount: 3,
    unresolved: [{ id: 'name-only', reasons: ['UNVERIFIED_LAB'] }],
    conflicts: [{ ids: ['legacy', 'canonical'], labId: 'lab', day: 'Rabu' }, { ids: ['legacy', 'canonical'], classId: 'a', day: 'Rabu' }],
    inheritedLabIds: ['legacy'],
  });
});

test('audit and overlap use Maps dated priority for timestamps, epoch milliseconds and ISO offsets', () => {
  const now = Date.parse('2030-01-01T00:00:00Z');
  const weekly = weeklySlot('Rabu', '10:00', '12:00');
  const start = Date.parse('2030-01-02T03:00:00Z');
  const lab = { classId: 'class', labId: 'lab' };
  const mixed = { ...lab, hari: 'Kamis', jamMulai: '14:00', jamSelesai: '15:00',
    startAt: Timestamp.fromMillis(start), endAt: '2030-01-02T12:00:00+07:00' };
  assert.deepEqual(readInterval(mixed), { kind: 'dated', start, end: start + 7_200_000 });
  assert.equal(overlapDay(weekly, readInterval(mixed), now), 'Rabu');
  assert.equal(overlapDay(weekly, readInterval({ startAt: start - 3_600_000, endAt: start }), now), undefined);
  assert.equal(readInterval({ ...mixed, startAt: '2030-01-02T10:00:00' }), null);
  const report = auditScheduleRecords(new Map([
    ['weekly', { ...lab, hari: 'Rabu', jamMulai: '10:00', jamSelesai: '12:00' }],
    ['mixed', mixed],
    ['ended', { ...lab, startAt: now - 7_200_000, endAt: now - 3_600_000 }],
  ]), new Map([['class', { praktikumId: 'course' }]]), new Map([['lab', { courseId: 'course' }]]), now);
  assert.deepEqual(report.conflicts, [{ ids: ['weekly', 'mixed'], labId: 'lab', day: 'Rabu' }, { ids: ['weekly', 'mixed'], classId: 'class', day: 'Rabu' }]);
  assert.deepEqual(report.unresolved, []);
});

const port = Number(process.env.PPK_SCHEDULE_EMULATOR_PORT || process.env.PPK_RULES_EMULATOR_PORT);
test('authenticated schedule API serializes writes and checks the entire calendar against the emulator',
  { skip: !port && 'Set PPK_RULES_EMULATOR_PORT for transaction integration' }, async (t) => {
    assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
    const app = initializeApp({ projectId: 'demo-ppk-rules' }, 'schedule-tests');
    const db = getFirestore(app);
    db.settings({ host: `127.0.0.1:${port}`, ssl: false });
    const profiles = { aslab: { uid: 'aslab', role: 'aslab', managedCourseIds: ['course-a'] },
      asprak: { uid: 'asprak', role: 'asprak' }, student: { uid: 'student', role: 'praktikan' } };
    const fixtures = {
      'users/aslab': profiles.aslab, 'users/asprak': profiles.asprak, 'users/student': profiles.student,
      'courses/course-a': { aktif: true }, 'courses/course-b': { aktif: true },
      'classes/class-a': { praktikumId: 'course-a' },
      'classes/class-other': { praktikumId: 'course-a' },
      'classes/class-b': { praktikumId: 'course-b', labId: 'lab-b' },
      'classes/class-c': { praktikumId: 'course-a', labId: 'lab-c' },
      'classes/class-d': { praktikumId: 'course-a', labId: 'lab-d' },
      'laboratories/class-a': { nama: 'Lab A', aktif: true, courseId: 'course-a' },
      'laboratories/lab-b': { nama: 'Lab B', aktif: true, courseId: 'course-b' },
      'laboratories/lab-c': { nama: 'Lab C', aktif: true, courseId: 'course-a' },
      'laboratories/lab-d': { nama: 'Lab D', aktif: true, courseId: 'course-a' },
      'labAssignments/class-a_asprak': { uid: 'asprak', classId: 'class-a', labId: 'class-a', courseId: 'course-a', active: true },
      'sessions/catalog-visible': { labId: 'class-a', classId: 'class-other' },
      'sessions/catalog-outside': { labId: 'lab-c', classId: 'class-c' },
      'classMembers/class-other_roster-student': { classId: 'class-other', uid: 'roster-student', nama: 'Student', nim: '10', active: true },
      'classMembers/class-c_hidden-student': { classId: 'class-c', uid: 'hidden-student', nama: 'Hidden', nim: '11', active: true },
    };
    t.after(async () => {
      try {
        const schedules = await db.collection('schedules').where('classId', 'in', ['class-a', 'class-b', 'class-c', 'class-d', 'class-other']).get();
        const batch = db.batch();
        for (const schedule of schedules.docs) batch.delete(schedule.ref);
        for (const path of [...Object.keys(fixtures), 'sessions/pinned-schedule', 'sessions/backfill-same', 'sessions/backfill-other']) batch.delete(db.doc(path));
        await batch.commit();
      } finally {
        await db.terminate();
        await deleteApp(app);
      }
    });
    await Promise.all(Object.entries(fixtures).map(([path, data]) => db.doc(path).set(data)));
    const identity = {
      verifyIdToken: async (token) => profiles[token.split('.')[1]] ? { uid: token.split('.')[1] } : null,
      readUserProfile: async (uid) => profiles[uid],
    };
    async function startServer(enabled) {
      const instance = createApp((api) => registerSchedules(api, identity, db, enabled)).listen(0, '127.0.0.1');
      t.after(() => new Promise((resolve) => instance.close(resolve)));
      await once(instance, 'listening');
      return instance;
    }
    const server = await startServer(true);
    const input = { action: 'save', classId: 'class-a', labId: 'class-a', hari: 'Rabu',
      jamMulai: '10:00', jamSelesai: '12:00', topik: 'Praktikum' };
    async function request(patch, actor = 'aslab', base = input, instance = server) {
      const response = await fetch(`http://127.0.0.1:${instance.address().port}/api/practicum/schedules`, {
        method: 'POST', headers: { 'Content-Type': 'application/json',
          ...(actor ? { Authorization: `Bearer test.${actor}.signature` } : {}) },
        body: JSON.stringify({ ...base, ...patch }),
      });
      return { status: response.status, body: await response.json() };
    }
    async function expectError(patch, status, code, actor) {
      const result = await request(patch, actor);
      assert.equal(result.status, status, JSON.stringify(result.body));
      assert.equal(result.body.error.code, code);
    }
    async function save(patch, actor) {
      const result = await request(patch, actor);
      assert.equal(result.status, 200, JSON.stringify(result.body));
      return result.body;
    }

    await expectError({}, 401, 'UNAUTHENTICATED', null);
    await expectError({}, 403, 'FORBIDDEN', 'student');
    await expectError({ classId: 'class-b', labId: 'lab-b' }, 403, 'SCHEDULE_LAB_FORBIDDEN', 'asprak');
    await expectError({ classId: 'class-b', labId: 'class-a' }, 409, 'SCHEDULE_LAB_REQUIRED');
    await expectError({ labId: undefined }, 409, 'SCHEDULE_LAB_REQUIRED');
    await expectError({ hari: 'holiday' }, 400, 'INVALID_INPUT');
    for (const patch of [{ extra: true }, { createdAt: 'fake' }, { updatedAt: 'fake' }, { createdBy: 'aslab' },
      { archived: true }, { praktikumId: 'course-b' }, { startAt: '09:00' }]) {
      await expectError(patch, 400, 'INVALID_INPUT');
    }
    await expectError({ labId: 'missing-lab' }, 409, 'SCHEDULE_LAB_REQUIRED');
    const disabled = await startServer(false);
    const disabledResponse = await request({}, 'aslab', input, disabled);
    assert.equal(disabledResponse.status, 503);
    assert.equal(disabledResponse.body.error.code, 'SCHEDULE_WRITES_DISABLED');
    for (const patch of [{ jamMulai: '9:00' }, { jamMulai: '12:00' }, { jamMulai: '13:00' }]) {
      await expectError(patch, 400, 'INVALID_INPUT');
    }
    const first = await save({ hari: '  rAbU  ' }, 'asprak');
    assert.equal(first.hari, 'Rabu');
    await expectError({ labId: 'lab-c' }, 403, 'SCHEDULE_LAB_FORBIDDEN', 'asprak');
    await expectError({ id: first.id, labId: 'lab-c' }, 403, 'SCHEDULE_LAB_FORBIDDEN', 'asprak');
    const assignment = db.doc('labAssignments/class-a_asprak');
    await assignment.update({ active: false });
    await expectError({ hari: 'Selasa' }, 403, 'SCHEDULE_LAB_FORBIDDEN', 'asprak');
    await assignment.set({ uid: 'asprak', classId: 'class-a', courseId: 'course-a', active: true });
    await expectError({ hari: 'Selasa' }, 403, 'SCHEDULE_LAB_FORBIDDEN', 'asprak');
    await assignment.set(fixtures['labAssignments/class-a_asprak']);
    const catalog = await request({ action: 'classes' }, 'asprak', {});
    assert.equal(catalog.status, 200);
    assert.deepEqual(catalog.body.classes.map(({ id }) => id).sort(), ['class-a', 'class-c', 'class-d', 'class-other']);
    assert.deepEqual(catalog.body.legacySchedules, []);
    assert.deepEqual(catalog.body.legacySessions, []);
    assert.deepEqual(catalog.body.members.map(({ id }) => id), ['roster-student']);
    const secondAssignment = db.doc('labAssignments/lab-c_asprak');
    try {
      await secondAssignment.set({ uid: 'asprak', labId: 'lab-c', courseId: 'course-a', active: true });
      const multiLab = await request({ action: 'classes' }, 'asprak', {});
      assert.deepEqual(multiLab.body.schedulingLabIds, ['class-a', 'lab-c']);
      assert.deepEqual(multiLab.body.members.map(({ id }) => id).sort(), ['hidden-student', 'roster-student']);
      const saved = await save({ classId: 'class-c', labId: 'lab-c', hari: 'Senin' }, 'asprak');
      assert.equal(saved.labId, 'lab-c');
      assert.equal((await request({ action: 'archive', id: saved.id }, 'asprak', {})).status, 200);
    } finally {
      await secondAssignment.delete();
    }
    await expectError({ action: 'classes' }, 403, 'FORBIDDEN', 'asprak');
    const independent = await save({ classId: 'class-other', hari: 'Jumat' }, 'asprak');
    assert.equal(independent.labId, 'class-a');
    assert.equal(independent.kelasId, 'class-other');
    const legacyClassInAnotherLab = await save({ classId: 'class-c', hari: 'Sabtu' }, 'asprak');
    assert.equal(legacyClassInAnotherLab.labId, 'class-a');
    await expectError({ classId: 'class-d', hari: 'Sabtu' }, 409, 'SCHEDULE_CONFLICT', 'asprak');
    await expectError({ classId: 'class-c', labId: 'lab-c', hari: 'Sabtu' }, 409, 'SCHEDULE_CLASS_CONFLICT');
    for (const id of [independent.id, legacyClassInAnotherLab.id]) {
      assert.equal((await request({ action: 'archive', id }, 'asprak', {})).status, 200);
    }
    await db.doc('classes/class-c').update({ aktif: false });
    await expectError({ classId: 'class-c', hari: 'Sabtu' }, 409, 'CLASS_INVALID');
    await db.doc('classes/class-c').update({ aktif: true });
    await db.doc('laboratories/lab-c').update({ aktif: false });
    await expectError({ labId: 'lab-c' }, 409, 'SCHEDULE_LAB_REQUIRED');
    await db.doc('laboratories/lab-c').update({ aktif: true });
    await expectError({ classId: 'class-other' }, 409, 'SCHEDULE_CONFLICT');
    await expectError({ labId: 'lab-c', jamMulai: '09:00', jamSelesai: '11:00' }, 409, 'SCHEDULE_CLASS_CONFLICT');
    await save({ labId: 'lab-c', jamMulai: '06:00', jamSelesai: '08:00' });
    await save({ labId: 'lab-c', hari: 'Selasa' });
    await save({ classId: 'class-other', labId: 'lab-c', jamMulai: '10:00', jamSelesai: '12:00' });
    const nonOverlap = await save({ labId: 'lab-c', jamMulai: '15:00', jamSelesai: '16:00' });
    await expectError({ id: nonOverlap.id, labId: 'lab-c', jamMulai: '11:00', jamSelesai: '12:00' }, 409, 'SCHEDULE_CLASS_CONFLICT');
    assert.equal((await request({ action: 'archive', id: nonOverlap.id }, 'asprak', {})).body.error.code, 'SCHEDULE_LAB_FORBIDDEN');
    await expectError({ id: first.id, classId: 'class-b', labId: 'lab-b' }, 400, 'INVALID_INPUT');
    for (const patch of [{ hari: 'RABU' }, { jamMulai: '11:00', jamSelesai: '13:00' },
      { jamMulai: '09:00', jamSelesai: '13:00' }]) {
      await expectError(patch, 409, 'SCHEDULE_CLASS_CONFLICT');
    }
    await save({ jamMulai: '08:00', jamSelesai: '09:00' });
    const adjacent = await save({ jamMulai: '12:00', jamSelesai: '13:00' });
    await save({ classId: 'class-b', labId: 'lab-b' });
    await save({ hari: 'Senin' });
    await save({ id: first.id, topik: 'Topik baru' });
    assert.equal((await db.doc(`schedules/${first.id}`).get()).data().createdBy, 'asprak');
    await expectError({ id: first.id, jamSelesai: '12:30' }, 409, 'SCHEDULE_CLASS_CONFLICT');
    const moved = await save({ id: first.id, labId: 'lab-c', hari: 'Kamis' });
    assert.equal(moved.labId, 'lab-c');
    assert.equal(moved.hari, 'Kamis');
    await db.doc('sessions/pinned-schedule').set({ scheduleId: first.id, labId: 'lab-c' });
    await expectError({ id: first.id, labId: 'class-a', hari: 'Kamis' }, 409, 'SCHEDULE_LAB_IN_USE');
    await save({});
    assert.equal((await request({ action: 'archive', id: adjacent.id }, 'asprak', {})).status, 200);
    await save({ labId: 'lab-c', jamMulai: '12:00', jamSelesai: '13:00' });

    const legacy = { classId: 'class-c', praktikumId: 'course-a', hari: 'Jumat',
      jamMulai: '10:00', jamSelesai: '12:00', ruang: 'Nama lama' };
    await db.doc('schedules/inherited').set(legacy);
    await expectError({ labId: 'lab-c', hari: 'Jumat' }, 409, 'SCHEDULE_CONFLICT');
    await save({ hari: 'Jumat' });
    await db.doc('schedules/ambiguous').set({ ...legacy, classId: 'class-a', hari: 'Sabtu', ruang: 'Lab A' });
    await expectError({ hari: 'Sabtu' }, 409, 'SCHEDULE_CLASS_CONFLICT');
    await expectError({ classId: 'class-other', hari: 'Sabtu' }, 409, 'SCHEDULE_LEGACY_UNRESOLVED');
    await save({ hari: 'Sabtu', jamMulai: '12:00', jamSelesai: '13:00' });

    const backfill = { ...legacy, classId: 'class-d', topik: 'Asli', hari: 'Senin' };
    await db.doc('schedules/backfill-same').set(backfill);
    await db.doc('schedules/backfill-other').set({ ...backfill, hari: 'Selasa', labId: null });
    await db.doc('schedules/backfill-empty').set({ ...backfill, hari: 'Kamis', labId: '' });
    await db.doc('sessions/backfill-same').set({ scheduleId: 'backfill-same', labId: 'lab-d' });
    await db.doc('sessions/backfill-other').set({ scheduleId: 'backfill-other', labId: 'lab-c' });
    const backfillInput = { classId: 'class-d', labId: 'lab-d' };
    await save({ ...backfillInput, id: 'backfill-same', hari: 'Senin' });
    await save({ ...backfillInput, id: 'backfill-empty', hari: 'Kamis' });
    await expectError({ ...backfillInput, id: 'backfill-other', hari: 'Selasa' }, 409, 'SCHEDULE_LAB_IN_USE');
    await save({ ...backfillInput, labId: undefined, id: 'backfill-other', hari: 'Selasa', topik: 'Metadata legacy' });
    assert.equal((await db.doc('schedules/backfill-other').get()).data().labId, null);
    assert.equal((await db.doc('schedules/backfill-other').get()).data().topik, 'Metadata legacy');
    assert.equal((await db.doc('sessions/backfill-other').get()).data().labId, 'lab-c');
    await save({ id: first.id, labId: 'lab-c', hari: 'Kamis', topik: 'Metadata aman' });

    const archive = (id, actor) => request({ action: 'archive', id }, actor, {});
    assert.equal((await archive('backfill-same', 'asprak')).status, 403);
    assert.equal((await archive('backfill-other', 'aslab')).body.error.code, 'SCHEDULE_LAB_REQUIRED');
    assert.equal((await archive('backfill-same', 'aslab')).status, 200);
    assert.equal((await db.doc('sessions/backfill-same').get()).data().labId, 'lab-d');

    const datedStart = new Date(Date.now() + 7 * 86_400_000);
    const wibDate = new Date(datedStart.getTime() + 7 * 3_600_000).toISOString().slice(0, 10);
    const start = Date.parse(wibDate + 'T15:00:00+07:00');
    const hari = days[new Date(start + 7 * 3_600_000).getUTCDay()];
    await db.doc('schedules/dated').set({ ...backfillInput, praktikumId: 'course-a', ruang: 'Lab D', topik: 'Dated',
      hari: days[(days.indexOf(hari) + 1) % 7], jamMulai: '15:00', jamSelesai: '16:00',
      startAt: Timestamp.fromMillis(start), endAt: start + 3_600_000 });
    await db.doc('schedules/ended').set({ ...backfillInput,
      startAt: start - 14 * 86_400_000, endAt: start - 14 * 86_400_000 + 3_600_000 });
    await save({ ...backfillInput, id: 'dated', hari: days[(days.indexOf(hari) + 1) % 7],
      jamMulai: '15:00', jamSelesai: '16:00', topik: 'Metadata bertanggal' });
    assert.equal((await db.doc('schedules/dated').get()).data().startAt.toMillis(), start);
    await expectError({ ...backfillInput, id: 'dated', hari, jamMulai: '15:00', jamSelesai: '16:00' }, 409, 'SCHEDULE_DATED_EDIT');
    await save({ ...backfillInput, hari, jamMulai: '14:00', jamSelesai: '15:00' });
    await expectError({ ...backfillInput, hari, jamMulai: '15:30', jamSelesai: '16:30' }, 409, 'SCHEDULE_CLASS_CONFLICT');
    await save({ ...backfillInput, hari, jamMulai: '16:00', jamSelesai: '17:00' });

    await db.doc('schedules/dated-other-class').set({ classId: 'class-other', labId: 'lab-c',
      praktikumId: 'course-a', startAt: start + 5 * 3_600_000, endAt: start + 6 * 3_600_000 });
    await expectError({ classId: 'class-other', hari, jamMulai: '20:30', jamSelesai: '21:30' }, 409, 'SCHEDULE_CLASS_CONFLICT');

    const race = await Promise.all([request({ hari: 'Minggu', labId: 'lab-c' }), request({ hari: 'Minggu' }, 'asprak')]);
    assert.deepEqual(race.map(({ status }) => status).sort(), [200, 409]);
    assert.equal(race.find(({ status }) => status === 409).body.error.code, 'SCHEDULE_CLASS_CONFLICT');
    const persisted = await db.collection('schedules').where('classId', '==', input.classId).get();
    assert.equal(persisted.docs.filter((doc) => doc.data().hari === 'Minggu').length, 1);
    const labRace = await Promise.all([
      request({ hari: 'Minggu', jamMulai: '17:00', jamSelesai: '18:00' }),
      request({ classId: 'class-other', hari: 'Minggu', jamMulai: '17:00', jamSelesai: '18:00' }),
    ]);
    assert.deepEqual(labRace.map(({ status }) => status).sort(), [200, 409]);
    assert.equal(labRace.find(({ status }) => status === 409).body.error.code, 'SCHEDULE_CONFLICT');
  });
