const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { readFileSync } = require('node:fs');
const ts = require('typescript');
const firestore = require('firebase/firestore');
const { initializeApp, deleteApp } = require('firebase/app');
const {
  collection, connectFirestoreEmulator, doc, getDocFromServer, getDocsFromServer, getFirestore, query, runTransaction, where,
  serverTimestamp, setDoc, terminate, updateDoc, writeBatch,
} = require('firebase/firestore');

const port = Number(process.env.PPK_RULES_EMULATOR_PORT);

function loadAssignmentService(db, overrides = {}, moduleName = 'services/aslab/labAssignmentService') {
  const source = readFileSync('src/' + moduleName + '.ts', 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } }).outputText;
  const local = { exports: {} };
  new Function('require', 'module', 'exports', code)((name) => {
    if (name === 'firebase/firestore') return { ...firestore, ...overrides };
    if (name === '@/config/firebase') return { getFirebaseDb: () => db };
    if (name === '@/config/firebaseApp') return { getFirebaseDb: () => db, hasConfiguredFirebaseApp: () => true };
    if (name === '@/services/scheduleApi') return {};
    if (name === '@/services/payments/paymentData') return {};
    if (name === '@/services/authService') return {};
    if (name.startsWith('@/')) return loadAssignmentService(db, overrides, name.slice(2));
    throw new Error(`Unexpected dependency: ${name}`);
  }, local, local.exports);
  return local.exports;
}

test('late attendance Firestore rules against the local emulator', {
  skip: !port && 'Set PPK_RULES_EMULATOR_PORT to a loopback emulator running firestore.rules',
}, async (t) => {
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
  const projectId = 'demo-ppk-rules';
  const sessionId = 'session-' + randomUUID();
  const uid = 'student-a';
  const classId = sessionId + '-class';
  const labId = sessionId + '-lab';
  const sessionPath = 'sessions/' + sessionId;
  const attendancePath = (id) => sessionPath + '/attendances/' + id;
  const finePath = (id) => 'fines/' + sessionId + '_' + id;
  const clients = [];

  function client(token) {
    const app = initializeApp({ projectId }, randomUUID());
    const db = getFirestore(app);
    connectFirestoreEmulator(db, '127.0.0.1', port, token ? { mockUserToken: token } : undefined);
    clients.push({ app, db });
    return db;
  }

  const admin = client('owner');
  const student = client({ sub: uid });
  const other = client({ sub: 'student-b' });
  const nonMember = client({ sub: 'student-c' });
  const directWriter = client({ sub: 'student-d' });
  const linkedWriter = client({ sub: 'student-e' });
  const wibStudent = client({ sub: 'student-f' });
  const assistant = client({ sub: 'assistant' });
  const anonymous = client();
  t.after(() => Promise.all(clients.map(async ({ app, db }) => {
    await terminate(db);
    await deleteApp(app);
  })));

  const session = {
    classId, labId, courseId: 'course-test', status: 'open', radiusMeters: 30,
    tanggal: '2020-01-01', jamMulai: '07:00', openedAt: new Date('2020-01-01T00:00:00Z'),
    gracePeriodMinutes: 15, lateFineAmount: 10000,
  };
  const batch = writeBatch(admin);
  batch.set(doc(admin, sessionPath), session);
  for (const id of [uid, 'student-b', 'student-c', 'student-d', 'student-e', 'student-f']) {
    batch.set(doc(admin, 'users/' + id), { uid: id, role: 'praktikan' });
  }
  for (const id of [uid, 'student-b', 'student-d', 'student-e', 'student-f']) {
    batch.set(doc(admin, 'classMembers/' + classId + '_' + id), { uid: id, classId, active: true });
  }
  batch.set(doc(admin, 'users/assistant'), { uid: 'assistant', role: 'asprak' });
  batch.set(doc(admin, 'laboratories/' + labId), { courseId: session.courseId, aktif: true });
  batch.set(doc(admin, 'classes/' + classId), { praktikumId: session.courseId, aktif: true });
  await batch.commit();

  const attendance = (id, late, distance = 14) => ({
    uid: id, sessionId, classId, status: 'hadir', recordedAt: serverTimestamp(),
    latitude: -7.95, longitude: 112.61, accuracy: 3, distanceMeters: distance, geofenceStatus: 'in_radius',
    lateStatus: late ? 'late' : 'on_time', lateMinutes: late ? 1 : 0,
    fineId: late ? sessionId + '_' + id : null,
  });
  const fine = (id, amount = 10000) => ({
    id: sessionId + '_' + id, uid: id, sessionId, attendanceId: attendancePath(id),
    amount, status: 'unpaid', labId, courseId: session.courseId, lateMinutes: 1,
  });
  async function submit(db, id, late) {
    return runTransaction(db, async (tx) => {
      const session = await tx.get(doc(db, sessionPath));
      const previous = await tx.get(doc(db, attendancePath(id)));
      const previousFine = await tx.get(doc(db, finePath(id)));
      assert.equal(session.data().status, 'open');
      if (previous.exists()) throw new Error('duplicate attendance');
      tx.set(doc(db, attendancePath(id)), attendance(id, late));
      if (late && !previousFine.exists()) tx.set(doc(db, finePath(id)), fine(id));
    });
  }

  await t.test('the owner can read the missing fine after reading the session and attendance', async () => {
    assert.equal((await getDocFromServer(doc(student, sessionPath))).exists(), true);
    assert.equal((await getDocFromServer(doc(student, attendancePath(uid)))).exists(), false);
    assert.equal((await getDocFromServer(doc(student, finePath(uid)))).exists(), false);
    await assert.rejects(getDocFromServer(doc(other, finePath(uid))), { code: 'permission-denied' });
    await assert.rejects(getDocFromServer(doc(assistant, finePath(uid))), { code: 'permission-denied' });
    await assert.rejects(getDocFromServer(doc(anonymous, finePath(uid))), { code: 'permission-denied' });
  });

  await t.test('fine for the wrong amount rolls back the attendance write', async () => {
    const invalid = writeBatch(student);
    invalid.set(doc(student, attendancePath(uid)), attendance(uid, true));
    invalid.set(doc(student, finePath(uid)), fine(uid, 1));
    await assert.rejects(invalid.commit(), { code: 'permission-denied' });
    assert.equal((await getDocFromServer(doc(admin, attendancePath(uid)))).exists(), false);
    assert.equal((await getDocFromServer(doc(admin, finePath(uid)))).exists(), false);
  });

  await t.test('a fine cannot be created without attendance evidence', async () => {
    await assert.rejects(setDoc(doc(student, finePath(uid)), fine(uid)), { code: 'permission-denied' });
    assert.equal((await getDocFromServer(doc(admin, finePath(uid)))).exists(), false);
  });

  await t.test('trusted attendance and fine records are readable after the same client batch is denied', async () => {
    const id = 'student-d';
    const writes = writeBatch(directWriter);
    writes.set(doc(directWriter, attendancePath(id)), attendance(id, true));
    writes.set(doc(directWriter, finePath(id)), fine(id));
    await assert.rejects(writes.commit(), { code: 'permission-denied' });
    await submit(admin, id, true);
    assert.equal((await getDocFromServer(doc(directWriter, finePath(id)))).data().amount, 10000);
  });

  await t.test('late attendance and correct fine commit once, while clock-manipulated on_time is denied and valid on_time writes no fine', async () => {
    await submit(admin, uid, true);
    assert.equal((await getDocFromServer(doc(student, attendancePath(uid)))).data().lateStatus, 'late');
    assert.equal((await getDocFromServer(doc(student, finePath(uid)))).data().amount, 10000);
    await assert.rejects(submit(admin, uid, true), /duplicate attendance/);
    await assert.rejects(setDoc(doc(student, finePath(uid)), fine(uid, 10000)), { code: 'permission-denied' });
    // Manipulasi jam perangkat: mengirim on_time saat server sudah melewati batas toleransi wajib ditolak.
    await assert.rejects(submit(other, 'student-b', false), { code: 'permission-denied' });
    assert.equal((await getDocFromServer(doc(admin, attendancePath('student-b')))).exists(), false);
    // Saat sesi masih dalam masa toleransi server, on_time diterima tanpa menerbitkan denda.
    await setDoc(doc(admin, sessionPath), { ...session, openedAt: new Date(Date.now() - 60_000) });
    await submit(admin, 'student-b', false);
    assert.equal((await getDocFromServer(doc(other, attendancePath('student-b')))).data().lateStatus, 'on_time');
    assert.equal((await getDocFromServer(doc(admin, finePath('student-b')))).exists(), false);
    await setDoc(doc(admin, sessionPath), session);
    await assert.rejects(getDocFromServer(doc(other, finePath(uid))), { code: 'permission-denied' });
    await assert.rejects(setDoc(doc(other, finePath(uid)), fine(uid)), { code: 'permission-denied' });
  });

  await t.test('on-time attendance cannot produce a fine', async () => {
    const id = 'student-b';
    await assert.rejects(setDoc(doc(other, finePath(id)), fine(id)), { code: 'permission-denied' });
  });

  await t.test('a fine cannot cite another student’s attendance', async () => {
    const id = 'student-e';
    const writes = writeBatch(linkedWriter);
    writes.set(doc(linkedWriter, attendancePath(id)), attendance(id, true));
    writes.set(doc(linkedWriter, finePath(id)), {
      ...fine(id), attendanceId: attendancePath(uid),
    });
    await assert.rejects(writes.commit(), { code: 'permission-denied' });
    assert.equal((await getDocFromServer(doc(admin, attendancePath(id)))).exists(), false);
    assert.equal((await getDocFromServer(doc(admin, finePath(id)))).exists(), false);
  });

  await t.test('the server clock rejects a late label within either grace window', async () => {
    const id = 'student-c';
    await setDoc(doc(admin, 'classMembers/' + classId + '_' + id), { uid: id, classId, active: true });
    const now = new Date();
    const wib = new Date(now.getTime() + 7 * 60 * 60_000).toISOString();
    for (const override of [
      { openedAt: new Date(now.getTime() - 60_000) },
      { tanggal: wib.slice(0, 10), jamMulai: wib.slice(11, 16) },
    ]) {
      await setDoc(doc(admin, sessionPath), { ...session, ...override });
      const writes = writeBatch(nonMember);
      writes.set(doc(nonMember, attendancePath(id)), attendance(id, true));
      writes.set(doc(nonMember, finePath(id)), fine(id));
      await assert.rejects(writes.commit(), { code: 'permission-denied' });
      assert.equal((await getDocFromServer(doc(admin, attendancePath(id)))).exists(), false);
      assert.equal((await getDocFromServer(doc(admin, finePath(id)))).exists(), false);
    }
  });

  await t.test('outside radius, no membership, wrong role and closed session are denied', async () => {
    await setDoc(doc(admin, sessionPath), session);
    // Use a fresh class membership for the nonmember check.
    await setDoc(doc(admin, 'classMembers/' + classId + '_student-c'), { active: false }, { merge: true });
    await assert.rejects(setDoc(doc(nonMember, attendancePath('student-c')), attendance('student-c', true)), { code: 'permission-denied' });
    await assert.rejects(setDoc(doc(assistant, attendancePath('assistant')), attendance('assistant', true)), { code: 'permission-denied' });
    await setDoc(doc(admin, 'classMembers/' + classId + '_student-c'), { uid: 'student-c', classId, active: true });
    await assert.rejects(setDoc(doc(nonMember, attendancePath('student-c')), attendance('student-c', true, 31)), { code: 'permission-denied' });
    await setDoc(doc(admin, sessionPath), { status: 'closed' }, { merge: true });
    await assert.rejects(setDoc(doc(nonMember, attendancePath('student-c')), attendance('student-c', true)), { code: 'permission-denied' });
  });

  await t.test('the assigned Asprak needs matching approved leave and cannot waive a paid fine', async () => {
    await setDoc(doc(admin, 'classAssignments', classId + '_assistant'), {
      uid: 'assistant', classId, courseId: session.courseId, active: true,
    });
    const waived = doc(assistant, finePath('student-d'));
    assert.equal((await getDocFromServer(waived)).data().status, 'unpaid');
    const waiver = { status: 'waived', updatedAt: serverTimestamp() };
    await assert.rejects(updateDoc(waived, waiver), { code: 'permission-denied' });
    const leave = doc(assistant, 'leaveRequests', sessionId + '_student-d');
    const submitted = { uid: 'student-d', sessionId, classId, status: 'pending', alasan: 'Izin',
      reviewedBy: null, reviewedAt: null };
    const decision = { status: 'approved', reviewedBy: 'assistant', reviewedAt: serverTimestamp(),
      updatedAt: serverTimestamp() };
    for (const wrong of [{ uid }, { sessionId: 'other-session' }]) {
      await setDoc(doc(admin, leave.path), { ...submitted, ...decision, ...wrong });
      await assert.rejects(updateDoc(waived, waiver), { code: 'permission-denied' });
    }
    await setDoc(doc(admin, leave.path), submitted);
    await assert.rejects(updateDoc(leave, decision), { code: 'permission-denied' });
    const writes = writeBatch(assistant);
    writes.update(leave, decision);
    writes.update(waived, waiver);
    await writes.commit();
    await assert.rejects(updateDoc(leave, decision), { code: 'permission-denied' });
    assert.equal((await getDocFromServer(waived)).data().status, 'waived');
    await setDoc(doc(admin, finePath(uid)), { status: 'paid', paidAt: serverTimestamp() }, { merge: true });
    assert.equal((await getDocFromServer(doc(student, finePath(uid)))).data().status, 'paid');
    await setDoc(doc(admin, 'leaveRequests', sessionId + '_' + uid), { ...submitted, uid, ...decision });
    await assert.rejects(updateDoc(doc(assistant, finePath(uid)), waiver), { code: 'permission-denied' });
  });

  await t.test('the scheduled time uses WIB when settling eligibility', async () => {
    const now = Date.now();
    const wibStart = new Date(now + (7 * 60 - 30) * 60_000).toISOString();
    await setDoc(doc(admin, sessionPath), {
      ...session, tanggal: wibStart.slice(0, 10), jamMulai: wibStart.slice(11, 16),
      openedAt: new Date(now - 30 * 60_000),
    });
    await assert.rejects(submit(wibStudent, 'student-f', true), { code: 'permission-denied' });
    await submit(admin, 'student-f', true);
    assert.equal((await getDocFromServer(doc(wibStudent, finePath('student-f')))).data().amount, 10000);
  });
});

test('scoped Firestore writes against the local emulator', {
  skip: !port && 'Set PPK_RULES_EMULATOR_PORT to a loopback emulator running firestore.rules',
}, async (t) => {
  const namespace = randomUUID();
  function client(token) {
    const app = initializeApp({ projectId: 'demo-ppk-rules' }, randomUUID());
    const db = getFirestore(app);
    connectFirestoreEmulator(db, '127.0.0.1', port, token ? { mockUserToken: token } : undefined);
    t.after(async () => { await terminate(db); await deleteApp(app); });
    return db;
  }
  const aslabUid = namespace + '-aslab';
  const asprakUid = namespace + '-asprak';
  const studentUid = namespace + '-student';
  const otherUid = namespace + '-other';
  const admin = client('owner');
  const aslab = client({ sub: aslabUid });
  const asprak = client({ sub: asprakUid });
  const student = client({ sub: studentUid });
  const other = client({ sub: otherUid });
  const anonymous = client();
  const courseId = namespace + '-course-a';
  const foreignCourse = namespace + '-course-b';
  const classId = namespace + '-lab-a';
  const foreignClass = namespace + '-lab-b';
  const scheduleId = namespace + '-schedule';
  const lab = { nama: 'Lab', courseId, latitude: -7.95, longitude: 112.61, radiusMeters: 30, aktif: true };
  const kelas = { nama: 'Kelas', praktikumId: courseId, labId: classId, aktif: true };
  const waktu = { jamMulai: '08:00', jamSelesai: '10:00' };
  const schedule = { classId, praktikumId: courseId, hari: 'Senin', ruang: 'Lab', topik: 'Topik', ...waktu };
  const timestamps = () => ({ createdAt: serverTimestamp(), updatedAt: serverTimestamp() });
  const day = (offset) => new Date(Date.now() + (offset * 24 + 7) * 3_600_000).toISOString().slice(0, 10);
  const onDate = (tanggal) => ({ tanggal, startAt: tanggal + 'T08:00:00', endAt: tanggal + 'T10:00:00' });
  const atClock = (tanggal, jamMulai, jamSelesai) => ({
    tanggal, jamMulai, jamSelesai, startAt: tanggal + 'T' + jamMulai + ':00', endAt: tanggal + 'T' + jamSelesai + ':00',
  });
  const session = {
    classId, labId: classId, courseId, praktikumId: courseId, scheduleId, status: 'closed',
    openedAt: null, closedAt: null, archived: false, topik: 'Topik', ruang: 'Lab', ...waktu,
    ...onDate(day(1)),
  };
  const sessionPath = (key) => 'sessions/' + namespace + '-' + key;
  const assignmentId = classId + '_' + asprakUid;
  const assignment = { uid: asprakUid, labId: classId, courseId, active: true };
  const classAssignment = { uid: asprakUid, classId, courseId, active: true };
  const denied = (work) => assert.rejects(work, { code: 'permission-denied' });
  const coordinate = (db, uid, course) => doc(db, 'membershipCoordination', uid, 'courses', course);
  const batch = writeBatch(admin);
  for (const [path, data] of Object.entries({
    'membershipCoordinationConfig/rollout': { ready: true },
    ['users/' + aslabUid]: { role: 'aslab', managedCourseIds: [courseId] },
    ['users/' + asprakUid]: { role: 'asprak' },
    ['users/' + studentUid]: { role: 'praktikan' },
    ['users/' + otherUid]: { role: 'praktikan' },
    ['courses/' + courseId]: { aktif: true },
    ['courses/' + foreignCourse]: { aktif: true },
    ['laboratories/' + foreignClass]: { ...lab, courseId: foreignCourse },
    ['classes/' + foreignClass]: { ...kelas, praktikumId: foreignCourse, labId: foreignClass },
    ['laboratories/' + namespace + '-legacy']: { ...lab, courseId: null },
    ['classMembers/' + classId + '_' + studentUid]: { classId, uid: studentUid, active: true },
  })) {
    batch.set(doc(admin, path), data);
  }
  await batch.commit();

  await t.test('Aslab manages both courses while lab and class references stay immutable', async () => {
    const bulk = writeBatch(aslab);
    bulk.set(doc(aslab, 'laboratories', classId), { ...lab, ...timestamps() });
    bulk.set(doc(aslab, 'classes', classId), { ...kelas, id: classId, ...timestamps() });
    await bulk.commit();
    await updateDoc(doc(aslab, 'laboratories', classId), { nama: 'Lab baru' });
    await updateDoc(doc(aslab, 'classes', classId), { archived: false });
    await updateDoc(doc(aslab, 'laboratories', foreignClass), { nama: 'Lab lintas mata kuliah' });
    await updateDoc(doc(aslab, 'classes', foreignClass), { nama: 'Kelas lintas mata kuliah' });
    await denied(updateDoc(doc(asprak, 'laboratories', classId), { nama: 'Tidak boleh' }));
    await denied(updateDoc(doc(student, 'laboratories', classId), { nama: 'Tidak boleh' }));
    await denied(updateDoc(doc(anonymous, 'laboratories', classId), { nama: 'Tidak boleh' }));
    await denied(updateDoc(doc(aslab, 'laboratories', foreignClass), { courseId }));
    await denied(updateDoc(doc(aslab, 'laboratories', classId), { courseId: foreignCourse }));
    await denied(updateDoc(doc(aslab, 'classes', foreignClass), { praktikumId: courseId }));
    await denied(updateDoc(doc(aslab, 'classes', classId), { praktikumId: foreignCourse }));
    await denied(updateDoc(doc(aslab, 'classes', classId), { unexpected: true }));
    const unscopedLab = { ...lab };
    delete unscopedLab.courseId;
    await denied(setDoc(doc(aslab, 'laboratories', namespace + '-unscoped'), unscopedLab));
    await denied(setDoc(doc(aslab, 'classes', namespace + '-unscoped'), { nama: 'Unscoped' }));
    await denied(setDoc(doc(aslab, 'classes', namespace + '-foreign-link'), { ...kelas, labId: foreignClass }));
    const foreignLabWithoutClass = namespace + '-other-foreign-lab';
    await setDoc(doc(admin, 'laboratories', foreignLabWithoutClass), { ...lab, courseId: foreignCourse });
    await setDoc(doc(aslab, 'classes', foreignLabWithoutClass), { nama: 'Kelas', praktikumId: courseId });
    await denied(updateDoc(doc(aslab, 'laboratories', namespace + '-legacy'), { courseId }));
    await denied(setDoc(doc(aslab, 'laboratories', namespace + '-missing-course'), { ...lab, courseId: 'missing' }));
    // Existing catalog reads are intentionally available to signed-in users.
    assert.equal((await getDocFromServer(doc(aslab, 'laboratories', foreignClass))).exists(), true);
    await denied(updateDoc(doc(student, 'classes', classId), { nama: 'Tidak boleh' }));
  });

  await t.test('new laboratory and class commit together only with a configured active course', async () => {
    const course = namespace + '-provisioned-course';
    const labId = namespace + '-provisioned-lab';
    const courseRef = doc(admin, 'courses', course);
    const newLab = { ...lab, id: labId, courseId: course };
    const newClass = { ...kelas, id: labId, labId, praktikumId: course };
    const createPair = (db) => {
      const writes = writeBatch(db);
      writes.set(doc(db, 'laboratories', labId), { ...newLab, ...timestamps() });
      writes.set(doc(db, 'classes', labId), { ...newClass, ...timestamps() });
      return writes.commit();
    };
    const assertAbsent = async () => {
      assert.equal((await getDocFromServer(doc(admin, 'laboratories', labId))).exists(), false);
      assert.equal((await getDocFromServer(doc(admin, 'classes', labId))).exists(), false);
    };
    await denied(createPair(aslab));
    await assertAbsent();
    await setDoc(courseRef, { kode: 'TEST', nama: 'Mata Kuliah Uji', aktif: false });
    await denied(createPair(aslab));
    await assertAbsent();
    await updateDoc(courseRef, { aktif: true });
    await denied(createPair(asprak));
    await denied(createPair(student));
    await denied(createPair(anonymous));
    await assertAbsent();
    const standaloneLab = labId + '-independent';
    await setDoc(doc(aslab, 'laboratories', standaloneLab), { ...newLab, id: standaloneLab, ...timestamps() });
    assert.equal((await getDocFromServer(doc(admin, 'classes', standaloneLab))).exists(), false);
    await setDoc(doc(aslab, 'labAssignments', standaloneLab + '_' + asprakUid), {
      uid: asprakUid, labId: standaloneLab, courseId: course, active: true,
    });
    await createPair(aslab);
    assert.equal((await getDocFromServer(doc(admin, 'laboratories', labId))).data().courseId, course);
    assert.equal((await getDocFromServer(doc(admin, 'classes', labId))).data().praktikumId, course);
  });

  await t.test('assignment creation stays deterministic and legacy revocation is limited to deactivation', async () => {
    await setDoc(doc(aslab, 'labAssignments', assignmentId), assignment);
    await updateDoc(doc(aslab, 'labAssignments', assignmentId), { active: false });
    await updateDoc(doc(aslab, 'labAssignments', assignmentId), { active: true });
    await denied(updateDoc(doc(aslab, 'labAssignments', assignmentId), { courseId: foreignCourse }));
    await denied(updateDoc(doc(aslab, 'labAssignments', assignmentId), { classId: foreignClass }));
    await denied(setDoc(doc(aslab, 'labAssignments', foreignClass + '_' + asprakUid), { ...assignment, labId: foreignClass }));
    await denied(setDoc(doc(aslab, 'labAssignments', classId + '_' + otherUid), { labId: classId, uid: otherUid, active: true }));
    await denied(updateDoc(doc(asprak, 'labAssignments', assignmentId), { active: false }));
    const legacyRef = doc(admin, 'labAssignments', namespace + '-legacy-assignment');
    await setDoc(legacyRef, { uid: asprakUid, classId, active: true });
    const aslabRef = doc(aslab, 'labAssignments', legacyRef.id);
    const revoke = { active: false, updatedAt: serverTimestamp(), updatedBy: aslabUid };
    await denied(updateDoc(doc(asprak, 'labAssignments', legacyRef.id), revoke));
    await denied(updateDoc(aslabRef, { ...revoke, uid: otherUid }));
    await updateDoc(aslabRef, revoke);
    await denied(updateDoc(aslabRef, { active: true }));
    assert.equal((await getDocFromServer(doc(admin, 'labAssignments', assignmentId))).data().active, true);
    const sparseId = `${classId}_${otherUid}`;
    await setDoc(doc(admin, 'labAssignments', sparseId), { active: true });
    await updateDoc(doc(aslab, 'labAssignments', sparseId), revoke);
    assert.equal((await getDocFromServer(doc(admin, 'labAssignments', sparseId))).data().active, false);
  });

  await t.test('schedule mutations, including overlapping writes and coordination writes, require the backend', async () => {
    await denied(setDoc(doc(asprak, 'classAssignments', assignmentId), classAssignment));
    await denied(setDoc(doc(aslab, 'classAssignments', assignmentId + '-wrong-id'), classAssignment));
    await denied(setDoc(doc(aslab, 'classAssignments', assignmentId), { ...classAssignment, courseId: foreignCourse }));
    await setDoc(doc(aslab, 'classAssignments', assignmentId), classAssignment);
    await setDoc(doc(admin, 'schedules', scheduleId), {
      ...schedule, startAt: '08:00', endAt: '10:00', ...timestamps(),
    });
    for (const actor of [aslab, asprak, student, anonymous]) {
      await denied(setDoc(doc(actor, 'schedules', scheduleId + '-overlap'), schedule));
      await denied(updateDoc(doc(actor, 'schedules', scheduleId), { topik: 'Topik baru', updatedAt: serverTimestamp() }));
      await denied(updateDoc(doc(actor, 'schedules', scheduleId), { archived: true }));
      await denied(setDoc(doc(actor, 'scheduleCoordination/writes'), { updatedAt: serverTimestamp() }));
    }
    assert.equal((await getDocFromServer(doc(asprak, 'schedules', scheduleId))).data().topik, schedule.topik);
    assert.equal((await getDocFromServer(doc(student, 'schedules', scheduleId))).data().topik, schedule.topik);
    await denied(getDocFromServer(doc(other, 'schedules', scheduleId)));
    await denied(setDoc(doc(aslab, 'practicumInitialization/demo'), { initializedBy: aslabUid, initializedAt: serverTimestamp() }));
  });

  await t.test('session creation requires an active class, matching references and server timestamps', async () => {
    await setDoc(doc(asprak, sessionPath('scheduled')), { ...session, ...timestamps() });
    await setDoc(doc(aslab, sessionPath('aslab')), { ...session, ...timestamps() });
    const forged = new Date('2020-01-01T00:00:00Z');
    for (const patch of [
      { classId: 'missing' }, { classId: foreignClass }, { scheduleId: 'missing' }, { labId: foreignClass },
      { courseId: foreignCourse }, { createdAt: forged }, { updatedAt: forged }, { jamSelesai: '07:30' },
      { tanggal: '28-11-2026' }, { startAt: day(1) + 'T06:00:00' }, { endAt: null },
    ]) {
      await denied(setDoc(doc(aslab, sessionPath('unavailable')), { ...session, ...timestamps(), ...patch }));
    }
    await denied(setDoc(doc(student, sessionPath('student')), { ...session, ...timestamps() }));
    const standaloneClassId = namespace + '-standalone';
    const standaloneScheduleId = scheduleId + '-standalone';
    const secondLabId = namespace + '-second-lab';
    await setDoc(doc(aslab, 'classes', standaloneClassId), { nama: 'Kelas', praktikumId: courseId });
    await setDoc(doc(aslab, 'laboratories', secondLabId), lab);
    // A lab link may be established on create, but adding it to a legacy
    // class would silently remap existing schedules outside the backend.
    const legacyPair = namespace + '-legacy-pair';
    await setDoc(doc(aslab, 'classes', legacyPair), { nama: 'Kelas legacy', praktikumId: courseId });
    await setDoc(doc(aslab, 'laboratories', legacyPair), lab);
    await denied(updateDoc(doc(aslab, 'classes', legacyPair), { labId: legacyPair }));
    await updateDoc(doc(aslab, 'classes', legacyPair), { nama: 'Kelas legacy baru' });
    await setDoc(doc(admin, 'schedules', standaloneScheduleId), {
      ...schedule, classId: standaloneClassId, labId: classId,
    });
    const standalone = { ...session, classId: standaloneClassId, scheduleId: standaloneScheduleId };
    await denied(setDoc(doc(aslab, sessionPath('different-lab')), { ...standalone, labId: secondLabId, ...timestamps() }));
    await setDoc(doc(aslab, sessionPath('matching-lab')), { ...standalone, ...timestamps() });
    await denied(updateDoc(doc(aslab, sessionPath('matching-lab')), { labId: secondLabId, updatedAt: serverTimestamp() }));
  });

  await t.test('Asprak can schedule and read an assigned class across independent lab IDs', async () => {
    const newLabId = namespace + '-mn-lab';
    const newSchedule = scheduleId + '-mn';
    await setDoc(doc(aslab, 'laboratories', newLabId), lab);
    await setDoc(doc(admin, 'schedules', newSchedule), { ...schedule, labId: newLabId });
    const data = { ...session, labId: newLabId, scheduleId: newSchedule, ...timestamps() };
    const path = sessionPath('mn');
    const ref = doc(aslab, 'classAssignments', assignmentId);
    await setDoc(doc(asprak, path), data);
    for (const name of ['sessions', 'schedules']) {
      const results = await getDocsFromServer(query(collection(asprak, name), where('classId', '==', classId)));
      assert.ok(results.docs.some((item) => item.data().labId === newLabId));
    }
    const leavePath = `leaveRequests/${namespace}-mn_${studentUid}`;
    await setDoc(doc(student, leavePath), {
      uid: studentUid, sessionId: `${namespace}-mn`, classId, alasan: 'Sakit',
      status: 'pending', reviewedBy: null, reviewedAt: null, ...timestamps(),
    });
    const leaves = query(collection(asprak, 'leaveRequests'),
      where('classId', '==', classId), where('sessionId', '==', `${namespace}-mn`));
    assert.equal((await getDocsFromServer(leaves)).size, 1);
    await updateDoc(doc(aslab, path), { archived: true, updatedAt: serverTimestamp() });
    assert.equal((await getDocsFromServer(leaves)).size, 1);
    await updateDoc(doc(aslab, 'laboratories', newLabId), { aktif: false });
    await denied(setDoc(doc(aslab, sessionPath('mn-inactive')), data));
    await updateDoc(ref, { active: false, updatedAt: serverTimestamp(), updatedBy: aslabUid });
    await denied(getDocFromServer(doc(asprak, path)));
    await denied(getDocFromServer(doc(asprak, 'schedules', newSchedule)));
    await denied(getDocFromServer(doc(asprak, leavePath)));
    assert.equal((await getDocFromServer(doc(student, path))).data().classId, classId);
    await setDoc(ref, classAssignment, { merge: true });
  });

  await t.test('session moves require source-class authority and historical reads require a class assignment', async () => {
    const origin = namespace + '-outside-lab';
    const linked = namespace + '-legacy-class';
    const schedule = scheduleId + '-legacy-source';
    await setDoc(doc(admin, 'laboratories', origin), lab);
    await setDoc(doc(admin, 'classes', linked), { ...kelas, labId: classId });
    const historical = { ...session, classId: linked, labId: origin, scheduleId: schedule, ...timestamps() };
    await setDoc(doc(admin, 'schedules', schedule), { classId: linked, praktikumId: courseId });
    const originSession = doc(admin, sessionPath('outside-source'));
    await setDoc(originSession, historical);
    await denied(updateDoc(doc(asprak, originSession.path), { labId: classId, updatedAt: serverTimestamp() }));
    await updateDoc(doc(aslab, originSession.path), { labId: classId, updatedAt: serverTimestamp() });
    await setDoc(doc(admin, 'classAssignments', linked + '_' + asprakUid), { ...classAssignment, classId: linked });
    await setDoc(doc(admin, sessionPath('verified-legacy')), { ...historical, labId: '', classId: linked });
    assert.equal((await getDocFromServer(doc(asprak, sessionPath('verified-legacy')))).exists(), true);
    const collision = namespace + '-collision';
    await setDoc(doc(admin, 'laboratories', collision), lab);
    await setDoc(doc(admin, 'labAssignments', `${collision}_${asprakUid}`), { ...assignment, labId: collision });
    await setDoc(doc(admin, 'classes', collision), { nama: 'Kelas mata kuliah lain', praktikumId: foreignCourse });
    await setDoc(doc(admin, sessionPath('unverified-collision')), { ...historical, labId: '', classId: collision });
    await denied(getDocFromServer(doc(asprak, sessionPath('unverified-collision'))));
  });

  await t.test('Aslab transfers canonical and legacy Praktikan memberships within the selected course atomically', async () => {
    const service = loadAssignmentService(aslab);
    const actor = { uid: aslabUid, role: 'aslab' };
    const destination = namespace + '-ppk-b';
    await setDoc(doc(admin, 'classes', destination), { nama: 'PPK B', praktikumId: courseId, aktif: true });
    for (const legacy of [false, true]) {
      const uid = namespace + (legacy ? '-tes123-legacy' : '-tes123');
      await setDoc(doc(admin, 'users', uid), { uid, role: 'praktikan' });
      const sourceId = legacy ? `${uid}-old-id` : `${classId}_${uid}`;
      const membership = { classId, uid, nama: 'tes123', nim: '123', active: true };
      await setDoc(doc(admin, 'classMembers', sourceId), membership);
      await setDoc(coordinate(admin, uid, courseId), { memberId: sourceId, classId });
      if (legacy) await denied(updateDoc(doc(aslab, 'classMembers', sourceId), {
        active: false, transferredToClassId: destination, updatedAt: serverTimestamp(),
      }));
      await assert.rejects(service.transferPraktikan(actor, classId, foreignClass, { ...membership, id: sourceId }), /mata kuliah yang sama/);
      await service.transferPraktikan(actor, classId, destination, { ...membership, id: sourceId });
      assert.equal((await getDocFromServer(doc(admin, 'classMembers', sourceId))).data().active, false);
      const target = (await getDocFromServer(doc(admin, 'classMembers', `${destination}_${uid}`))).data();
      assert.deepEqual([target.uid, target.classId, target.active], [uid, destination, true]);
    }
  });

  await t.test('single and bulk membership share the course guard, and competing transfers preserve other courses and history', async () => {
    const uid = namespace + '-multicourse-praktikan';
    const learner = client({ sub: uid });
    const assignment = loadAssignmentService(aslab);
    const practicum = loadAssignmentService(aslab, {}, 'services/practicumService');
    const actor = { uid: aslabUid, role: 'aslab' };
    const source = { uid, nama: 'Praktikan Multi', nim: '123', classId };
    const [left, right] = ['left', 'right'].map((suffix) => namespace + '-transfer-' + suffix);
    const membership = (id) => doc(admin, 'classMembers', id + '_' + uid);
    await setDoc(doc(admin, 'users', uid), { uid, role: 'praktikan' });
    for (const id of [left, right]) {
      await setDoc(doc(admin, 'classes', id), { nama: id, praktikumId: courseId, aktif: true });
    }
    const single = (kelasId) => practicum.saveClassMemberToFirestore(
      { id: aslabUid, peran: 'aslab' }, { id: uid, nama: source.nama, nim: source.nim, kelasId },
    );
    const bulk = (target, course) => assignment.commitBulkPraktikan(actor, '', [{
      id: 'row', index: 1, status: 'accepted', isValid: true, data: { ...source, email: 'qa@example.test' },
    }], { classId: target, courseId: course, provisionUsers: async () => [{ rowId: 'row', outcome: 'existing', uid }] });
    await single(classId);
    await assert.rejects(single(left), /kelas paralel/);
    const conflict = await bulk(left, courseId);
    assert.equal(conflict.successCount, 0);
    assert.match(conflict.errors[0], /kelas paralel/);
    assert.equal((await bulk(foreignClass, foreignCourse)).successCount, 1);
    const secondLab = namespace + '-membership-second-lab';
    await setDoc(doc(admin, 'laboratories', secondLab), lab);
    for (const [suffix, scopedClass, labId] of [
      ['first', classId, classId], ['second-lab', classId, secondLab],
      ['other-course', foreignClass, foreignClass], ['outside-class', left, classId],
    ]) {
      const id = namespace + '-membership-' + suffix;
      for (const collection of ['schedules', 'sessions']) {
        await setDoc(doc(admin, collection, id), { classId: scopedClass, labId });
        if (scopedClass === left) await denied(getDocFromServer(doc(learner, collection, id)));
        else assert.equal((await getDocFromServer(doc(learner, collection, id))).data().labId, labId);
      }
    }

    const history = sessionPath('membership-history') + '/attendances/' + uid;
    const historicalFine = 'fines/' + namespace + '-membership-history_' + uid;
    const historicalLeave = 'leaveRequests/' + namespace + '-membership-history_' + uid;
    await setDoc(doc(admin, sessionPath('membership-history')), { ...session, archived: true });
    await setDoc(doc(admin, history), { uid, classId, status: 'hadir' });
    await setDoc(doc(admin, historicalFine), { uid, classId, status: 'paid' });
    await setDoc(doc(admin, historicalLeave), { uid, classId, status: 'approved' });
    const outcomes = await Promise.allSettled([left, right].map((target) => assignment.transferPraktikan(actor, classId, target, source)));
    assert.equal(outcomes.filter(({ status }) => status === 'fulfilled').length, 1);
    assert.equal((await getDocFromServer(membership(classId))).data().active, false);
    assert.equal((await getDocFromServer(membership(foreignClass))).data().active, true);
    const targets = await Promise.all([left, right].map((id) => getDocFromServer(membership(id))));
    assert.equal(targets.filter((item) => item.data()?.active === true).length, 1);
    assert.equal((await getDocFromServer(doc(learner, history))).data().status, 'hadir');
    assert.equal((await getDocFromServer(doc(learner, historicalFine))).data().status, 'paid');
    assert.equal((await getDocFromServer(doc(learner, historicalLeave))).data().status, 'approved');
    await denied(getDocFromServer(doc(learner, 'classes', classId)));
  });

  await t.test('membership coordinates serialize enrollment, transfer and revoke across two clients', async () => {
    const secondClient = client({ sub: aslabUid });
    const actor = { uid: aslabUid, role: 'aslab' };
    const secondClass = namespace + '-race-class';
    await setDoc(doc(admin, 'classes', secondClass), { ...kelas });
    const bootstrap = async (suffix) => {
      const uid = namespace + '-' + suffix;
      await setDoc(doc(admin, 'users', uid), { uid, role: 'praktikan' });
      return uid;
    };
    const memberRef = (db, room, uid) => doc(db, 'classMembers', room + '_' + uid);
    const single = (svc, uid, kelasId) => svc.saveClassMemberToFirestore(
      { id: aslabUid, peran: 'aslab' }, { id: uid, nama: 'Race fixture', nim: '123', kelasId },
    );
    const count = async (uid) => {
      const docs = await Promise.all([classId, secondClass].map((id) => getDocFromServer(memberRef(admin, id, uid))));
      return docs.filter((item) => item.data()?.active === true).length;
    };
    const normal = loadAssignmentService(aslab, {}, 'services/practicumService');
    const transfers = loadAssignmentService(secondClient);
    for (const [mode, sameCourse] of [['single', true], ['single', false], ['bulk', true]]) {
      const uid = await bootstrap(mode + '-' + sameCourse);
      let arrivals = 0;
      let open;
      const gate = new Promise((resolve) => { open = resolve; });
      const read = { async getDocsFromServer(q) {
        const before = await getDocsFromServer(q);
        assert.equal(before.size, 0);
        if (++arrivals === 2) open();
        await gate;
        return before;
      } };
      const first = loadAssignmentService(aslab, read, 'services/practicumService');
      const second = loadAssignmentService(secondClient, read, 'services/practicumService');
      const bulk = loadAssignmentService(secondClient, read);
      const target = sameCourse ? secondClass : foreignClass;
      const other = mode === 'single' ? single(second, uid, target)
        : bulk.commitBulkPraktikan(actor, '', [
          { id: 'row', index: 1, status: 'accepted', isValid: true, data: { nama: 'Bulk', nim: '123', email: 'test@example.test' } },
        ], { courseId, classId: target, provisionUsers: async () => [{ rowId: 'row', outcome: 'existing', uid }] })
          .then(({ successCount }) => { if (!successCount) throw Error('Bulk conflict'); });
      const outcomes = await Promise.allSettled([single(first, uid, classId), other]);
      assert.equal(outcomes.filter((item) => item.status === 'fulfilled').length, sameCourse ? 1 : 2);
      assert.equal(await count(uid), 1);
      const pointer = (await getDocFromServer(coordinate(admin, uid, courseId))).data();
      assert.equal((await getDocFromServer(doc(admin, 'classMembers', pointer.memberId))).data().active, true);
      if (!sameCourse) assert.equal((await getDocFromServer(coordinate(admin, uid, foreignCourse))).data().classId, foreignClass);
    }

    const moving = await bootstrap('transfer-race');
    await single(normal, moving, classId);
    await Promise.allSettled([
      transfers.transferPraktikan(actor, classId, secondClass, { uid: moving, nama: 'Race fixture', nim: '123' }),
      single(normal, moving, classId),
    ]);
    assert.equal(await count(moving), 1);
    assert.equal((await getDocFromServer(coordinate(admin, moving, courseId))).data().classId, secondClass);

    const revoked = await bootstrap('revoke-race');
    await single(normal, revoked, classId);
    await Promise.allSettled([
      normal.deleteClassMemberFromFirestore({ id: aslabUid, peran: 'aslab' }, revoked, classId),
      single(loadAssignmentService(secondClient, {}, 'services/practicumService'), revoked, secondClass),
    ]);
    assert.ok(await count(revoked) <= 1);
    await single(normal, revoked, secondClass);
    assert.equal(await count(revoked), 1);
    await denied(firestore.deleteDoc(coordinate(aslab, revoked, courseId)));

    const batchUids = await Promise.all(Array.from({ length: 5 }, (_, index) => bootstrap('batch-' + index)));
    const imported = await transfers.commitBulkPraktikan(actor, '', batchUids.map((uid, index) => ({
      id: uid, index: index + 1, status: 'accepted', isValid: true,
      data: { nama: 'Import ' + index, nim: String(index + 100), email: `bulk${index}@example.test` },
    })), {
      courseId, classId,
      provisionUsers: async ({ users }) => users.map(({ rowId }) => ({ rowId, uid: rowId, outcome: 'existing' })),
    });
    assert.deepEqual(imported.errors, []);
    assert.equal(imported.successCount, batchUids.length);

    const legacy = await bootstrap('legacy-unindexed');
    await setDoc(memberRef(admin, classId, legacy), { uid: legacy, classId, active: true });
    await assert.rejects(single(normal, legacy, secondClass), /kelas paralel/);
    const direct = { uid: legacy, classId: secondClass, nama: 'Legacy', nim: '123', active: true, ...timestamps() };
    await denied(setDoc(memberRef(aslab, secondClass, legacy), direct));
    await setDoc(doc(admin, 'membershipCoordinationConfig/rollout'), { ready: false });
    const bypass = writeBatch(aslab);
    bypass.set(memberRef(aslab, secondClass, legacy), direct);
    bypass.set(coordinate(aslab, legacy, courseId), { memberId: secondClass + '_' + legacy, classId: secondClass });
    await denied(bypass.commit());
    assert.equal(await count(legacy), 1);
    await firestore.deleteDoc(memberRef(admin, classId, legacy));
    await setDoc(doc(admin, 'membershipCoordinationConfig/rollout'), { ready: true });
  });

  await t.test('sparse class assignment identity is listed and removal retries after a concurrent assignment write', async () => {
    const uid = namespace + '-legacy-asprak';
    const removalClass = namespace + '-removal-class';
    const otherClass = namespace + '-retained-class';
    const assignmentRef = doc(admin, 'classAssignments', `${removalClass}_${uid}`);
    const legacyRef = doc(admin, 'classAssignments', `${namespace}-legacy-pair`);
    const profile = { uid, nama: 'Asprak Uji', email: 'asprak@example.test', nip: '421', role: 'asprak' };
    const actor = { uid: aslabUid, role: 'aslab' };
    await setDoc(doc(admin, 'users', uid), profile);
    await setDoc(doc(admin, 'classes', removalClass), { ...kelas, asprakUids: [uid] });
    await setDoc(doc(admin, 'classes', otherClass), { ...kelas, asprakUids: [uid] });
    await setDoc(doc(admin, 'classAssignments', `${otherClass}_${uid}`), { uid, classId: otherClass, courseId, active: true });
    await setDoc(assignmentRef, { classId: removalClass, active: true });
    const service = loadAssignmentService(aslab);
    const listed = await service.fetchClassAspraks(removalClass);
    assert.equal(listed[0]?.uid, uid);
    await service.unassignAsprakFromClass(actor, removalClass, uid);
    assert.equal((await getDocFromServer(assignmentRef)).data().active, false);
    await setDoc(legacyRef, { classId: removalClass, uid, courseId, active: true });
    let insertion;
    const concurrent = loadAssignmentService(aslab, {
      async getDocsFromServer(ref) {
        const result = await getDocsFromServer(ref);
        if (!insertion && result.docs.some((item) => item.id === legacyRef.id)) {
          insertion = (async () => {
            await firestore.deleteDoc(assignmentRef);
            await service.assignSingleAsprakToClass(actor, removalClass, courseId, profile);
          })();
        }
        await insertion;
        return result;
      },
    });
    await concurrent.unassignAsprakFromClass(actor, removalClass, uid);
    assert.ok(insertion);
    assert.equal((await getDocFromServer(assignmentRef)).data().active, false);
    assert.equal((await getDocFromServer(legacyRef)).data().active, false);
    assert.deepEqual((await getDocFromServer(doc(admin, 'classes', removalClass))).data().asprakUids, []);
    assert.equal((await getDocFromServer(doc(admin, 'classAssignments', `${otherClass}_${uid}`))).data().active, true);
  });

  await t.test('multi-class assignment preserves unrelated classes and reconciles duplicate active pairs', async () => {
    const service = loadAssignmentService(aslab);
    const actor = { uid: aslabUid, role: 'aslab' };
    const uid = namespace + '-multi';
    const profile = { uid, nama: 'Asprak Multi', nip: '128', email: 'multi@example.test' };
    const [one, two, three] = ['one', 'two', 'three'].map((id) => namespace + '-' + id);
    await setDoc(doc(admin, 'users', uid), { ...profile, role: 'asprak' });
    await Promise.all([one, two, three].map((id) => setDoc(doc(admin, 'classes', id), { ...kelas, asprakUids: [] })));
    const duplicate = doc(admin, 'classAssignments', namespace + '-duplicate');
    await setDoc(duplicate, { uid, classId: one, courseId, active: true });
    await service.assignSingleAsprakToClass(actor, one, courseId, profile);
    assert.equal((await getDocFromServer(duplicate)).data().active, false);
    await service.assignSingleAsprakToClass(actor, two, courseId, profile);
    assert.deepEqual((await getDocFromServer(doc(admin, 'classes', one))).data().asprakUids, [uid]);
    const imported = await service.commitBulkAsprak(actor, three, courseId,
      [{ id: 'r1', index: 1, data: profile, status: 'accepted', isValid: true }],
      { provisionUsers: async () => [{ rowId: 'r1', outcome: 'existing', uid }] });
    assert.equal(imported.successCount, 1);
    await service.transferAsprak(actor, one, three, { ...profile, courseId });
    const active = async (id) => (await getDocFromServer(doc(admin, 'classAssignments', id + '_' + uid))).data().active;
    assert.equal(await active(one), false);
    assert.equal(await active(two), true);
    assert.equal(await active(three), true);
    assert.deepEqual((await getDocFromServer(doc(admin, 'classes', one))).data().asprakUids, []);
    assert.deepEqual((await getDocFromServer(doc(admin, 'classes', three))).data().asprakUids, [uid]);
    await service.unassignAsprakFromClass(actor, three, uid);
    await service.unassignAsprakFromClass(actor, three, uid);
    assert.equal(await active(three), false);
    assert.deepEqual((await getDocFromServer(doc(admin, 'classes', three))).data().asprakUids, []);
    assert.equal(await active(two), true);
    assert.deepEqual((await getDocFromServer(doc(admin, 'classes', two))).data().asprakUids, [uid]);
    const rejected = writeBatch(aslab);
    rejected.set(doc(aslab, 'classAssignments', `${three}_${uid}`), { uid, classId: three, courseId, active: true }, { merge: true });
    rejected.update(doc(aslab, 'classes', three), { asprakUids: [uid], praktikumId: foreignCourse });
    await denied(rejected.commit());
    assert.equal(await active(three), false);
    assert.deepEqual((await getDocFromServer(doc(admin, 'classes', three))).data().asprakUids, []);
  });

  await t.test('devices are client write-only and Asprak audit scope requires an active assigned class', async () => {
    const device = 'users/' + studentUid + '/devices/device';
    const fields = { token: 'ExpoPushToken[fixture]', platform: 'web', lastActiveAt: serverTimestamp() };
    await setDoc(doc(student, device), { ...fields, createdAt: serverTimestamp() });
    await updateDoc(doc(student, device), fields);
    for (const reader of [student, asprak, aslab, other]) await denied(getDocFromServer(doc(reader, device)));
    await denied(updateDoc(doc(other, device), fields));
    await firestore.deleteDoc(doc(student, device));
    const audit = 'notifications/' + namespace + '-audit';
    await setDoc(doc(admin, audit), { classId, recipientUid: studentUid });
    assert.equal((await getDocFromServer(doc(aslab, audit))).exists(), true);
    assert.equal((await getDocFromServer(doc(asprak, audit))).exists(), true);
    await denied(getDocFromServer(doc(student, audit)));
    await denied(getDocFromServer(doc(asprak, 'users', studentUid)));
    const secondClass = namespace + '-audit-second';
    await setDoc(doc(admin, 'classes', secondClass), kelas);
    await setDoc(doc(admin, 'classAssignments', secondClass + '_' + asprakUid), { ...classAssignment, classId: secondClass });
    await updateDoc(doc(admin, audit), { classId: secondClass });
    assert.equal((await getDocFromServer(doc(asprak, audit))).exists(), true);
    await updateDoc(doc(admin, 'classes', secondClass), { aktif: false });
    await denied(getDocFromServer(doc(asprak, audit)));
    await updateDoc(doc(admin, audit), { classId: namespace + '-foreign' });
    await denied(getDocFromServer(doc(asprak, audit)));
    await updateDoc(doc(admin, audit), { classId: firestore.deleteField() });
    await denied(getDocFromServer(doc(asprak, audit)));
  });

  await t.test('server rejects past or impossible dates and preserves historical session operations', async () => {
    const create = { ...session, ...timestamps() };
    await denied(setDoc(doc(aslab, sessionPath('yesterday')), { ...create, ...onDate(day(-1)) }));
    await denied(setDoc(doc(aslab, sessionPath('impossible')), { ...create, ...onDate('2099-02-31') }));
    const wibNow = new Date(Date.now() + 7 * 3_600_000).toISOString();
    const localDay = wibNow.slice(0, 10);
    if (wibNow.slice(11, 19) > '00:00:00') {
      await denied(setDoc(doc(aslab, sessionPath('past-today')), { ...create, ...atClock(localDay, '00:00', '23:59') }));
    }
    // There is no valid future same-day interval in the last two minutes.
    if (wibNow.slice(11, 16) < '23:57') {
      await setDoc(doc(aslab, sessionPath('today')), { ...create, ...atClock(localDay, '23:58', '23:59') });
    }
    await setDoc(doc(asprak, sessionPath('tomorrow')), { ...create, ...onDate(day(1)) });
    const replacement = sessionPath('replacement-outside-slot');
    await setDoc(doc(asprak, replacement), { ...create, ...atClock(day(3), '13:00', '14:00') });
    assert.equal((await getDocFromServer(doc(asprak, replacement))).data().scheduleId, scheduleId);
    await denied(setDoc(doc(asprak, sessionPath('replacement-other-lab')), {
      ...create, ...atClock(day(3), '13:00', '14:00'), labId: foreignClass,
    }));
    await denied(updateDoc(doc(asprak, sessionPath('tomorrow')), { ...onDate(day(-1)), updatedAt: serverTimestamp() }));
    if (wibNow.slice(11, 19) > '00:00:00') {
      await denied(updateDoc(doc(asprak, sessionPath('tomorrow')), { ...atClock(localDay, '00:00', '23:59'), updatedAt: serverTimestamp() }));
    }
    await updateDoc(doc(asprak, sessionPath('tomorrow')), { ...onDate(day(2)), updatedAt: serverTimestamp() });
    const oldPath = sessionPath('history');
    await setDoc(doc(admin, oldPath), { ...session, ...onDate(day(-1)), status: 'open',
      openedAt: new Date(Date.now() - 60_000) });
    assert.equal((await getDocFromServer(doc(student, oldPath))).data().tanggal, day(-1));
    await updateDoc(doc(asprak, oldPath), { status: 'closed', closedAt: serverTimestamp(), updatedAt: serverTimestamp() });
    await updateDoc(doc(aslab, oldPath), { topik: 'Koreksi topik', updatedAt: serverTimestamp() });
    await updateDoc(doc(aslab, oldPath), { archived: true, updatedAt: serverTimestamp() });
    assert.equal((await getDocFromServer(doc(aslab, oldPath))).data().topik, 'Koreksi topik');
    const oldUnopened = sessionPath('unopened-history');
    await setDoc(doc(admin, oldUnopened), { ...session, ...onDate(day(-1)) });
    await denied(updateDoc(doc(aslab, oldUnopened), {
      jamSelesai: '11:00', endAt: day(-1) + 'T11:00:00', updatedAt: serverTimestamp(),
    }));
    await updateDoc(doc(aslab, oldUnopened), { topik: 'Koreksi sesi lama', updatedAt: serverTimestamp() });
    await updateDoc(doc(aslab, oldUnopened), { archived: true, updatedAt: serverTimestamp() });
  });

  await t.test('Asprak needs a valid class assignment and cannot bypass the scheduled lab', async () => {
    const ordinaryClass = namespace + '-assignment-class';
    const alternateLab = namespace + '-assignment-other-lab';
    const alternateSchedule = namespace + '-assignment-schedule';
    const ref = doc(admin, 'classAssignments', ordinaryClass + '_' + asprakUid);
    const classRef = doc(admin, 'classes', ordinaryClass);
    await setDoc(classRef, { nama: 'Kelas mandiri', praktikumId: courseId });
    await setDoc(doc(admin, 'laboratories', alternateLab), lab);
    await setDoc(doc(admin, 'schedules', alternateSchedule), { ...schedule, classId: ordinaryClass, labId: alternateLab });
    const data = { ...session, classId: ordinaryClass, scheduleId: alternateSchedule, labId: alternateLab };
    const path = sessionPath('assignment');
    await setDoc(doc(admin, 'labAssignments', alternateLab + '_' + asprakUid), { ...assignment, labId: alternateLab });
    await denied(getDocFromServer(doc(asprak, classRef.path)));
    await denied(setDoc(doc(asprak, path), { ...data, ...timestamps() }));
    const valid = { ...classAssignment, classId: ordinaryClass };
    for (const patch of [{ active: false }, { uid: studentUid }, { classId }, { courseId: foreignCourse }]) {
      await setDoc(ref, { ...valid, ...patch });
      await denied(getDocFromServer(doc(asprak, classRef.path)));
      await denied(setDoc(doc(asprak, path), { ...data, ...timestamps() }));
    }
    await setDoc(ref, valid);
    for (const patch of [{ aktif: false }, { archived: true }]) {
      await setDoc(classRef, { nama: 'Kelas mandiri', praktikumId: courseId, ...patch });
      await denied(setDoc(doc(asprak, path), { ...data, ...timestamps() }));
    }
    await setDoc(classRef, { nama: 'Kelas mandiri', praktikumId: courseId });
    assert.equal((await getDocFromServer(doc(asprak, classRef.path))).exists(), true);
    await denied(getDocFromServer(doc(asprak, 'classes', foreignClass)));
    const foreignSchedule = alternateSchedule + '-foreign';
    await setDoc(doc(admin, 'schedules', foreignSchedule), {
      ...schedule, classId: foreignClass, praktikumId: foreignCourse, labId: foreignClass,
    });
    await denied(setDoc(doc(asprak, sessionPath('outside-assignment')), {
      ...data, classId: foreignClass, courseId: foreignCourse, praktikumId: foreignCourse,
      scheduleId: foreignSchedule, labId: foreignClass, ...timestamps(),
    }));
    await denied(setDoc(doc(asprak, path), { ...data, labId: classId, ...timestamps() }));
    await denied(setDoc(doc(anonymous, path), { ...data, ...timestamps() }));
    await setDoc(doc(asprak, path), { ...data, ...timestamps() });
    await denied(updateDoc(doc(asprak, path), { labId: classId, updatedAt: serverTimestamp() }));
    await denied(updateDoc(doc(aslab, path), { labId: classId, updatedAt: serverTimestamp() }));
    await updateDoc(doc(asprak, path), { ...onDate(day(2)), updatedAt: serverTimestamp() });
    await updateDoc(doc(admin, 'laboratories', alternateLab), { aktif: false });
    await denied(updateDoc(doc(asprak, path), { ...onDate(day(3)), updatedAt: serverTimestamp() }));
    await updateDoc(doc(asprak, path), { topik: 'Metadata kelas penugasan', updatedAt: serverTimestamp() });
    await updateDoc(doc(aslab, path), { topik: 'Metadata tetap sah', updatedAt: serverTimestamp() });
  });

  await t.test('only authorized Aslab or Asprak can archive unopened or closed sessions', async () => {
    const archive = { archived: true, updatedAt: serverTimestamp() };
    const openedAt = new Date(Date.now() - 60_000);
    await setDoc(doc(admin, sessionPath('open')), { ...session, status: 'open', openedAt });
    await setDoc(doc(admin, sessionPath('completed')), { ...session, openedAt, closedAt: new Date() });
    await setDoc(doc(admin, sessionPath('legacy-scheduled')), { ...session, status: 'scheduled' });
    const unopenedPath = sessionPath('archive-unopened');
    await setDoc(doc(admin, unopenedPath), session);
    const transitionPath = sessionPath('transition');
    await setDoc(doc(admin, transitionPath), session);
    const open = { status: 'open', openedAt: serverTimestamp(), updatedAt: serverTimestamp() };
    await denied(updateDoc(doc(student, transitionPath), open));
    await updateDoc(doc(asprak, transitionPath), open);
    await updateDoc(doc(asprak, transitionPath), {
      status: 'closed', closedAt: serverTimestamp(), updatedAt: serverTimestamp(),
    });
    await setDoc(doc(admin, sessionPath('foreign')), {
      ...session, classId: foreignClass, courseId: foreignCourse, praktikumId: foreignCourse, labId: foreignClass,
    });
    await denied(updateDoc(doc(asprak, sessionPath('foreign')), archive));
    await denied(updateDoc(doc(asprak, sessionPath('open')), archive));
    await denied(updateDoc(doc(aslab, sessionPath('open')), archive));
    await denied(updateDoc(doc(anonymous, sessionPath('foreign')), archive));
    await updateDoc(doc(aslab, sessionPath('foreign')), archive);
    await denied(updateDoc(doc(student, unopenedPath), archive));
    await denied(updateDoc(doc(asprak, unopenedPath), { ...archive, topik: 'Tidak boleh' }));
    await updateDoc(doc(asprak, unopenedPath), archive);
    await updateDoc(doc(aslab, sessionPath('completed')), archive);
    await updateDoc(doc(aslab, sessionPath('legacy-scheduled')), archive);
    const archived = (await getDocFromServer(doc(asprak, unopenedPath))).data();
    assert.equal(archived.archived, true);
    assert.equal(archived.status, 'closed');
    assert.equal(archived.openedAt, null);
  });

  await t.test('leave review and AI updates enforce role, reviewer, timestamp and decision isolation', async () => {
    const leaveSession = namespace + '-leave-review';
    await setDoc(doc(admin, 'sessions', leaveSession), session);
    const requestPath = 'leaveRequests/' + leaveSession + '_' + studentUid;
    await setDoc(doc(student, requestPath), {
      uid: studentUid, sessionId: leaveSession, classId, alasan: 'Sakit',
      status: 'pending', reviewedBy: null, reviewedAt: null, ...timestamps(),
    });
    const decision = { status: 'approved', reviewedBy: asprakUid, reviewedAt: serverTimestamp(), updatedAt: serverTimestamp() };
    const forged = new Date('2020-01-01T00:00:00Z');
    for (const patch of [{ reviewedBy: aslabUid }, { reviewedAt: forged }, { updatedAt: forged }]) {
      await denied(updateDoc(doc(asprak, requestPath), { ...decision, ...patch }));
    }
    const ai = { ai: { label: 'sakit' }, updatedAt: serverTimestamp() };
    await denied(updateDoc(doc(student, requestPath), { ...ai, updatedAt: forged }));
    await denied(updateDoc(doc(student, requestPath), { ...ai, status: 'approved' }));
    await denied(updateDoc(doc(other, requestPath), ai));
    await updateDoc(doc(student, requestPath), ai);
    await updateDoc(doc(asprak, requestPath), decision);
    assert.equal((await getDocFromServer(doc(student, requestPath))).data().status, 'approved');
    await denied(updateDoc(doc(student, requestPath), ai));
    await denied(updateDoc(doc(asprak, requestPath), { ...decision, status: 'rejected' }));
    const rejectedPath = requestPath + '-second';
    await setDoc(doc(admin, rejectedPath), { uid: studentUid, sessionId: leaveSession, classId, alasan: 'Sakit', status: 'pending' });
    await updateDoc(doc(asprak, rejectedPath), { ...decision, status: 'rejected' });
    const scopedPath = requestPath + '-aslab-scope';
    const foreignPath = requestPath + '-foreign-scope';
    const review = { uid: studentUid, sessionId: leaveSession, classId, alasan: 'Sakit', status: 'pending' };
    await setDoc(doc(admin, scopedPath), review);
    await setDoc(doc(admin, foreignPath), { ...review, classId: foreignClass });
    const scoped = getDocsFromServer(query(collection(aslab, 'leaveRequests'), where('classId', '==', classId)));
    assert.ok((await scoped).docs.some((snapshot) => snapshot.ref.path === scopedPath));
    await denied(getDocsFromServer(collection(aslab, 'leaveRequests')));
    assert.equal((await getDocFromServer(doc(aslab, foreignPath))).exists(), true);
    await denied(getDocFromServer(doc(asprak, foreignPath)));
    await denied(updateDoc(doc(asprak, foreignPath), decision));
    await denied(updateDoc(doc(anonymous, foreignPath), { ...decision, reviewedBy: aslabUid }));
    await denied(updateDoc(doc(aslab, foreignPath), decision));
    await denied(updateDoc(doc(aslab, foreignPath), { ...decision, reviewedBy: aslabUid, reviewedAt: forged }));
    await denied(updateDoc(doc(aslab, foreignPath), { ...decision, reviewedBy: aslabUid, updatedAt: forged }));
    await updateDoc(doc(aslab, foreignPath), { ...decision, reviewedBy: aslabUid });
    await updateDoc(doc(aslab, scopedPath), { ...decision, reviewedBy: aslabUid, reviewNote: 'Disetujui' });
  });

  await t.test('only Aslab manages membership across valid courses and academic identity stays immutable', async () => {
    const newcomer = namespace + '-new-student';
    const newcomerDb = client({ sub: newcomer });
    const profile = { uid: newcomer, role: 'praktikan', nama: 'Nama Uji', nim: '001234', ...timestamps() };
    const ref = doc(newcomerDb, 'users', newcomer);
    await denied(setDoc(ref, { ...profile, managedCourseIds: [courseId] }));
    await setDoc(ref, profile);
    await denied(updateDoc(ref, { nim: '1234', updatedAt: serverTimestamp() }));
    await denied(updateDoc(ref, { role: 'aslab', updatedAt: serverTimestamp() }));
    await updateDoc(ref, { nama: 'Nama Baru', updatedAt: serverTimestamp() });
    const member = { uid: newcomer, nama: 'Nama Baru', nim: '001234', active: true, ...timestamps() };
    for (const [target, course] of [[classId, courseId], [foreignClass, foreignCourse]]) {
      const memberId = target + '_' + newcomer;
      const write = writeBatch(aslab);
      write.set(doc(aslab, 'classMembers', memberId), { ...member, classId: target });
      write.set(coordinate(aslab, newcomer, course), { memberId, classId: target });
      await write.commit();
    }
    for (const db of [asprak, student, anonymous]) {
      await denied(updateDoc(doc(db, 'classMembers', foreignClass + '_' + newcomer), {
        active: false, updatedAt: serverTimestamp(),
      }));
    }
    await denied(updateDoc(doc(aslab, 'classMembers', foreignClass + '_' + newcomer), {
      classId, updatedAt: serverTimestamp(),
    }));
    await denied(setDoc(doc(aslab, 'classMembers', 'missing_' + newcomer), { ...member, classId: 'missing' }));
  });

  await t.test('attendance notes accept up to 120 characters and payments stay server-only', async () => {
    const id = namespace + '-open';
    const path = sessionPath('open') + '/attendances/' + studentUid;
    const attendance = {
      uid: studentUid, sessionId: id, classId, status: 'hadir', recordedAt: serverTimestamp(),
      latitude: -7.95, longitude: 112.61, distanceMeters: 5, geofenceStatus: 'in_radius',
      lateStatus: 'on_time', lateMinutes: 0, fineId: null,
    };
    await updateDoc(doc(admin, sessionPath('open')), { openedAt: new Date(Date.now() - 5_000) });
    await denied(setDoc(doc(student, path), { ...attendance, catatan: 'a'.repeat(121) }));
    await denied(setDoc(doc(student, path), { ...attendance, catatan: 121 }));
    await denied(setDoc(doc(student, path), { ...attendance, catatan: 'a'.repeat(120) }));
    await setDoc(doc(admin, path), { ...attendance, catatan: 'a'.repeat(120) });
    const payment = 'payments/' + id;
    await setDoc(doc(admin, payment), { uid: studentUid, status: 'pending' });
    assert.equal((await getDocFromServer(doc(student, payment))).data().status, 'pending');
    await denied(getDocFromServer(doc(other, payment)));
    await denied(updateDoc(doc(student, payment), { status: 'success' }));
    await denied(updateDoc(doc(aslab, payment), { status: 'success' }));
    await updateDoc(doc(admin, sessionPath('open')), { archived: true });
    await updateDoc(doc(admin, 'classMembers', classId + '_' + studentUid), { active: false });
    assert.equal((await getDocFromServer(doc(student, path))).exists(), true);
    await denied(getDocFromServer(doc(other, path)));
    await denied(getDocFromServer(doc(student, 'users', otherUid)));
    await denied(getDocsFromServer(query(collection(student, 'classMembers'), where('classId', '==', classId))));
  });
});
