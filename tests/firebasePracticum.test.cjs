const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { test } = require('node:test');
const ts = require('typescript');

const asisten = { id: 'auth-asisten', peran: 'aslab', nama: 'Asisten Uji' };
const praktikan = { id: 'auth-praktikan', peran: 'praktikan', nama: 'Praktikan Uji', kelasId: '' };
const wibDay = (offset) => new Date(Date.now() + (offset * 24 + 7) * 3_600_000).toISOString().slice(0, 10);
const inputSesi = {
  kelasId: 'kelas-a', scheduleId: 'jadwal-a', topik: 'React Native',
  ruang: 'Lab 3', tanggal: wibDay(1), jamMulai: '10:00', jamSelesai: '12:00',
};

test('class creation persists the only catalog course instead of a hardcoded course', async () => {
  const { docs, service } = setup({
    'courses/course-only': { nama: 'Praktikum Uji', kode: 'UJI', aktif: true },
  });
  const saved = await service.saveClassToFirestore(asisten, { nama: 'Kelas satu course' });
  assert.equal(docs.get('classes/' + saved.id).praktikumId, 'course-only');
});

test('class creation requires a valid selection from multiple courses and rejects stale catalog choices', async () => {
  const { docs, service } = setup({
    'courses/one': { nama: 'Satu', kode: 'ONE', aktif: true },
    'courses/two': { nama: 'Dua', kode: 'TWO', aktif: true },
    'courses/inactive': { nama: 'Nonaktif', kode: 'OFF', aktif: false },
  });
  await assert.rejects(service.saveClassToFirestore(asisten, { nama: 'Tanpa pilihan' }), /Pilih mata kuliah/);
  await assert.rejects(service.saveClassToFirestore(asisten, {
    nama: 'Katalog berubah', praktikumId: 'one', expectedSingleCourse: true,
  }), /Katalog mata kuliah sudah berubah/);
  for (const praktikumId of ['inactive', 'praktikum-ppk', 'outside-catalog']) {
    await assert.rejects(service.saveClassToFirestore(asisten, { nama: 'Pilihan tidak sah', praktikumId }), /tidak tersedia atau nonaktif/);
  }
  await assert.rejects(service.saveClassToFirestore({ ...asisten, peran: 'asprak' }, { nama: 'Di luar scope', praktikumId: 'two' }));
  const saved = await service.saveClassToFirestore(asisten, { nama: 'Kelas dua', praktikumId: 'two' });
  assert.equal(docs.get('classes/' + saved.id).praktikumId, 'two');
  assert.equal(docs.get('classes/' + saved.id).praktikumKode, 'TWO');
  docs.delete('courses/two');
  await assert.rejects(service.saveClassToFirestore(asisten, { nama: 'Pilihan lama', praktikumId: 'two' }), /tidak tersedia/);
  assert.equal([...docs.keys()].filter((path) => path.startsWith('classes/')).length, 1);
});

test('empty active course catalog rejects class creation without writing', async () => {
  const { docs, service } = setup({ 'courses/inactive': { nama: 'Nonaktif', kode: 'OFF', aktif: false } });
  await assert.rejects(service.saveClassToFirestore(asisten, { nama: 'Kelas' }), /Belum ada mata kuliah aktif/);
  assert.equal(docs.size, 1);
});

test('class edit preserves stored course and laboratory even with a different requested course', async () => {
  const original = { nama: 'Awal', praktikumId: 'course-old', labId: 'lab-old', praktikumKode: 'OLD', createdBy: 'creator' };
  const { docs, service } = setup({ 'classes/existing': original });
  const saved = await service.saveClassToFirestore(asisten, { id: 'existing', nama: 'Nama baru', praktikumId: 'other' });
  assert.equal(saved.praktikumId, 'course-old');
  assert.deepEqual(docs.get('classes/existing'), { ...original, nama: 'Nama baru', updatedAt: 'server-time' });
  await assert.rejects(service.saveClassToFirestore(asisten, { id: 'missing', nama: 'Kelas hilang' }), /tidak tersedia/);
  assert.equal(docs.size, 1);
});

function setup(initial = {}, postSchedule = async () => { throw new Error("Unexpected schedule request"); }) {
  const docs = new Map(Object.entries(initial));
  const listeners = new Map();
  const user = { uid: praktikan.id, email: 'uji@example.test', displayName: null };
  const snapshot = (ref) => ({
    ref,
    id: ref.split('/').at(-1),
    exists: () => docs.has(ref),
    data: () => docs.get(ref),
  });
  let transactionQueue = Promise.resolve();
  const applyWrites = (pending) => {
    for (const [ref, value, merge] of pending) {
      if (value === undefined) docs.delete(ref);
      else docs.set(ref, merge ? { ...docs.get(ref), ...value } : value);
    }
  };
  const firestore = {
    getFirestore: () => ({}),
    doc: (_db, ...segments) => segments.length ? segments.join('/') : { id: 'new-session' },
    collection: (_db, name) => name,
    where: (...params) => params,
    limit: (count) => count,
    query: (name, ...filters) => ({ name, filter: filters[0], filters }),
    getDocsFromServer: async (target) => {
      const name = typeof target === 'string' ? target : target.name;
      const matches = [...docs.keys()].filter((ref) => ref.startsWith(name + '/')
        && (target.filters ?? []).every(([field, , value]) => docs.get(ref)[field] === value)).map(snapshot);
      return { empty: matches.length === 0, docs: matches };
    },
    getDoc: async (ref) => snapshot(ref),
    getDocs: async ({ name, filter }) => ({
      docs: [...docs.keys()]
        .filter((ref) => ref.startsWith(name + '/') && docs.get(ref)[filter[0]] === filter[2])
        .map(snapshot),
    }),
    setDoc: async (ref, data, options) => applyWrites([[ref, data, options?.merge]]),
    updateDoc: async (ref, data) => applyWrites([[ref, data, true]]),
    serverTimestamp: () => 'server-time',
    runTransaction: (_db, work) => {
      const result = transactionQueue.then(async () => {
        const pending = [];
        const get = async (ref) => {
          assert.equal(pending.length, 0, 'Firestore reads must precede writes');
          return snapshot(ref);
        };
        const tx = {
          get,
          set: (ref, data) => pending.push([ref, data]),
          update: (ref, data) => pending.push([ref, data, true]),
          delete: (ref) => pending.push([ref]),
        };
        const value = await work(tx);
        applyWrites(pending);
        return value;
      });
      transactionQueue = result.catch(() => {});
      return result;
    },
    onSnapshot: (target, ...args) => {
      const [callback] = typeof args[0] === 'function' ? args : args.slice(1);
      listeners.set(target.name ?? target, callback);
      const scope = target.filter?.[0] === 'classId' ? target.name + ':' + target.filter[2] : undefined;
      if (scope) listeners.set(scope, callback);
      return () => {
        if (listeners.get(target.name ?? target) === callback) listeners.delete(target.name ?? target);
        if (scope) listeners.delete(scope);
      };
    },
  };

  function load(name) {
    const file = path.resolve('src', name + '.ts');
    const source = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const module = { exports: {} };
    const nativeRequire = createRequire(file);
    const requireSource = (id) => {
      if (id === '@/services/scheduleApi') return { postSchedule };
      if (id === 'firebase/firestore') return firestore;
      if (id === 'firebase/app') return { getApps: () => [{}], getApp: () => ({}) };
      if (id === 'firebase/auth') {
        return {
          createUserWithEmailAndPassword: async () => ({ user }),
          updateProfile: async (current, fields) => Object.assign(current, fields),
        };
      }
      if (id === '@/config/firebase') return { getFirebaseAuth: () => ({}), getFirebaseDb: () => ({}) };
      return id.startsWith('@/') ? load(id.slice(2)) : nativeRequire(id);
    };
    vm.runInThisContext(`(function(require,module,exports){${source}\n})`, { filename: file })(
      requireSource, module, module.exports,
    );
    return module.exports;
  }

  const emit = (collection, paths, hasPendingWrites = false) => listeners.get(collection)({
    docs: paths.map(snapshot),
    metadata: { hasPendingWrites },
  });
  return { docs, emit, listeners, user, load, service: load('services/practicumService') };
}

test('post-commit practicum notification errors resolve as a warning', async () => {
  const { service } = setup();
  assert.equal(await service.isPracticumNotificationUnconfirmed(async () => ({ failedTokens: [] })), false);
  assert.equal(await service.isPracticumNotificationUnconfirmed(async () => ({ failedTokens: ['fixture'] })), true);
  assert.equal(await service.isPracticumNotificationUnconfirmed(async () => {
    throw new Error('notification event request failed');
  }), true);
});

test('assistant session listener emits empty results and waits on pending writes', () => {
  const { service, emit } = setup({ 'sessions/sesi-1': { ...inputSesi, status: 'open' } });
  const seen = [];
  const noop = () => {};
  service.subscribePracticumRealtime(asisten, {
    onSessions: (sessions) => seen.push(sessions),
    onClasses: noop, onSchedules: noop, onMembers: noop,
  });
  emit('sessions', ['sessions/sesi-1'], true);
  assert.deepEqual(seen, []);
  emit('sessions', ['sessions/sesi-1']);
  emit('sessions', []);
  assert.equal(seen[0][0].id, 'sesi-1');
  assert.deepEqual(seen[1], []);
});

test('membership requires a registered student and active class, with no self-enrollment', async () => {
  const { docs, service } = setup({
    'classes/kelas-a': { archived: false, praktikumId: 'course-a' },
    'classes/kelas-b': { archived: true, praktikumId: 'course-a' },
    'users/auth-praktikan': { uid: praktikan.id, role: 'praktikan' },
  });
  const input = { id: praktikan.id, nama: praktikan.nama, kelasId: 'kelas-a' };
  await assert.rejects(() => service.saveClassMemberToFirestore(praktikan, input), /asisten/i);
  await assert.rejects(() => service.saveClassMemberToFirestore(asisten, { ...input, id: undefined }));
  await assert.rejects(() => service.saveClassMemberToFirestore(asisten, { ...input, id: 'unknown' }));
  await assert.rejects(() => service.saveClassMemberToFirestore(asisten, { ...input, kelasId: 'kelas-b' }));
  await service.saveClassMemberToFirestore(asisten, input);
  const ref = 'classMembers/kelas-a_auth-praktikan';
  assert.equal(docs.get(ref).uid, praktikan.id);
  assert.equal(docs.get(ref).createdAt, 'server-time');
  await service.deleteClassMemberFromFirestore(asisten, praktikan.id, 'kelas-a');
  assert.equal(docs.get(ref).active, false);
});

test('scoped multi-praktikum enrollment allows different praktikumId but blocks parallel classes in same praktikumId', async () => {
  const { docs, service } = setup({
    'classes/kelas-ppk-a': { archived: false, praktikumId: 'praktikum-ppk' },
    'classes/kelas-ppk-b': { archived: false, praktikumId: 'praktikum-ppk' },
    'classes/kelas-so-a': { archived: false, praktikumId: 'praktikum-so' },
    'users/auth-praktikan': { uid: praktikan.id, role: 'praktikan' },
  });

  await service.saveClassMemberToFirestore(asisten, {
    id: praktikan.id,
    nama: praktikan.nama,
    kelasId: 'kelas-ppk-a',
  });
  await service.saveClassMemberToFirestore(asisten, {
    id: praktikan.id,
    nama: praktikan.nama,
    kelasId: 'kelas-so-a',
  });

  assert.equal(docs.get('classMembers/kelas-ppk-a_auth-praktikan').active, true);
  assert.equal(docs.get('classMembers/kelas-so-a_auth-praktikan').active, true);

  await assert.rejects(
    () =>
      service.saveClassMemberToFirestore(asisten, {
        id: praktikan.id,
        nama: praktikan.nama,
        kelasId: 'kelas-ppk-b',
      }),
    /Hanya boleh mengambil 1 kelas paralel per praktikum/,
  );
});

test('findSameCourseClassConflict allows cross-course enrollment and catches parallel same-course classes', () => {
  const { findSameCourseClassConflict } = setup().service;
  const classes = [
    { id: 'kelas-ppk-c', nama: 'PPK C', praktikumId: 'praktikum-ppk' },
    { id: 'kelas-ppk-a', nama: 'PPK A', praktikumId: 'praktikum-ppk' },
    { id: 'kelas-bd-b', nama: 'Basis Data B', praktikumId: 'praktikum-bd' },
  ];
  const members = [
    { id: 'uid-1', kelasId: 'kelas-ppk-c' },
    { id: 'uid-2', kelasId: 'kelas-bd-b' },
    { id: 'uid-2', kelasId: 'kelas-ppk-c' },
  ];

  assert.equal(findSameCourseClassConflict(members, classes, 'uid-1', 'kelas-bd-b'), null);
  assert.equal(findSameCourseClassConflict(members, classes, 'uid-1', 'kelas-ppk-c'), null);
  assert.deepEqual(findSameCourseClassConflict(members, classes, 'uid-1', 'kelas-ppk-a'), {
    fromClassId: 'kelas-ppk-c',
    fromClassName: 'PPK C',
    toClassId: 'kelas-ppk-a',
    toClassName: 'PPK A',
  });
  assert.deepEqual(findSameCourseClassConflict(members, classes, 'uid-2', 'kelas-ppk-a'), {
    fromClassId: 'kelas-ppk-c',
    fromClassName: 'PPK C',
    toClassId: 'kelas-ppk-a',
    toClassName: 'PPK A',
  });
});

test('membership listener opens class subscriptions only for canonical active records and revokes them', () => {
  const ref = 'classMembers/kelas-a_auth-praktikan';
  const { docs, service, listeners, emit } = setup({
    [ref]: { uid: praktikan.id, classId: 'kelas-a' },
    'classMembers/wrong-id': { uid: praktikan.id, classId: 'kelas-b', active: true },
  });
  const noop = () => {};
  const sessions = [];
  service.subscribePracticumRealtime(praktikan, {
    onMembers: noop,
    onClasses: noop,
    onSchedules: noop,
    onSessions: (snapshot) => sessions.push(snapshot),
  });
  emit('classMembers', [ref, 'classMembers/wrong-id']);
  assert.equal(listeners.has('sessions'), false);
  assert.deepEqual(sessions.at(-1), []);
  docs.set(ref, { ...docs.get(ref), active: true });
  emit('classMembers', [ref]);
  assert.equal(listeners.has('sessions'), true);
  docs.set(ref, { ...docs.get(ref), active: false });
  emit('classMembers', [ref]);
  assert.equal(listeners.has('sessions'), false);
  assert.deepEqual(sessions.at(-1), []);
});

test('registration and auth observer converge on the real UID without enrolling the account', async () => {
  const { docs, user, load } = setup();
  const { daftarPraktikan, kePenggunaAplikasi, pastikanProfil } = load('services/authService');
  const registered = { nama: 'Nama Registrasi', email: user.email, password: 'password-uji' };
  await Promise.all([pastikanProfil(user), daftarPraktikan(registered)]);
  const profile = docs.get('users/' + user.uid);
  assert.equal(profile.uid, user.uid);
  assert.equal(profile.nama, registered.nama);
  assert.equal(profile.role, 'praktikan');
  assert.equal(kePenggunaAplikasi({ ...profile, kelasId: 'kelas-a' }).kelasId, '');
  assert.deepEqual([...docs.keys()], ['users/' + user.uid]);
});

test('registration retains leading-zero NIM and ignores subsequent attempts to replace it', async () => {
  const { docs, user, load } = setup();
  const { daftarPraktikan, pastikanProfil } = load('services/authService');
  await daftarPraktikan({ nama: 'Nama Registrasi', nim: '001245', email: user.email, password: 'password-uji' });
  await pastikanProfil(user, 'Nama Baru', '009999');
  const profile = docs.get('users/' + user.uid);
  assert.equal(profile.nim, '001245');
  assert.equal(profile.nama, 'Nama Baru');
});

test('assistant session lifecycle preserves relations, audit history and archived data', async () => {
  const { docs, service } = setup({
    'classes/kelas-a': { archived: false, praktikumId: 'praktikum-ppk', labId: 'kelas-a' },
    'laboratories/kelas-a': { courseId: 'praktikum-ppk', aktif: true },
    'schedules/jadwal-a': { classId: 'kelas-a', labId: 'kelas-a', archived: false },
  });
  await assert.rejects(() => service.saveSessionToFirestore(praktikan, inputSesi), /asisten/i);
  const { id } = await service.saveSessionToFirestore(asisten, { ...inputSesi, scheduleId: undefined });
  const ref = 'sessions/' + id;
  await service.saveSessionToFirestore(asisten, { ...inputSesi, id, tanggal: wibDay(2) });
  await assert.rejects(() => service.saveSessionToFirestore(asisten, { ...inputSesi, id, kelasId: 'kelas-b' }));
  await assert.rejects(() => service.saveSessionToFirestore(asisten, { ...inputSesi, id, scheduleId: 'jadwal-b' }));
  await service.updateSessionStatusInFirestore(asisten, id, 'open');
  await assert.rejects(() => service.deleteSessionFromFirestore(asisten, id));
  await assert.rejects(() => service.saveSessionToFirestore(asisten, { ...inputSesi, id }));
  await service.saveSessionToFirestore({ ...asisten, id: 'other-assistant' }, {
    ...inputSesi, id, scheduleId: undefined, tanggal: wibDay(2), topik: 'Topik Baru',
  });
  await service.updateSessionStatusInFirestore(asisten, id, 'closed');
  await assert.rejects(() => service.updateSessionStatusInFirestore(asisten, id, 'open'));
  docs.set(ref + '/attendances/' + praktikan.id, { uid: praktikan.id });
  await service.deleteSessionFromFirestore(asisten, id);
  assert.equal(docs.get(ref).topik, 'Topik Baru');
  assert.equal(docs.get(ref).classId, 'kelas-a');
  assert.equal(docs.get(ref).scheduleId, 'jadwal-a');
  assert.equal(docs.get(ref).asistenUid, asisten.id);
  assert.equal(docs.get(ref).openedAt, 'server-time');
  assert.equal(docs.get(ref).closedAt, 'server-time');
  assert.equal(docs.get(ref).archived, true);
  assert.ok(docs.has(ref + '/attendances/' + praktikan.id));
  await assert.rejects(() => service.saveSessionToFirestore(asisten, { ...inputSesi, id }));
});

test('session service rejects manual past and invalid dates while preserving old metadata edits', async () => {
  const { service, docs } = setup({
    'classes/kelas-a': { praktikumId: 'praktikum-ppk' },
    'laboratories/lab-a': { courseId: 'praktikum-ppk', aktif: true },
    'schedules/jadwal-a': { classId: 'kelas-a', labId: 'lab-a' },
  });
  await assert.rejects(() => service.saveSessionToFirestore(asisten, { ...inputSesi, tanggal: wibDay(-1) }), /sebelum hari ini/);
  await assert.rejects(() => service.saveSessionToFirestore(asisten, { ...inputSesi, tanggal: '2099-02-31' }), /kalender yang valid/);
  const current = await service.saveSessionToFirestore(asisten, { ...inputSesi, tanggal: wibDay(1) });
  await assert.rejects(() => service.saveSessionToFirestore(asisten, { ...inputSesi, id: current.id, tanggal: wibDay(-1) }), /sebelum hari ini/);
  const path = 'sessions/' + current.id;
  docs.set(path, { ...docs.get(path), tanggal: wibDay(-1) });
  await service.saveSessionToFirestore(asisten, { ...inputSesi, id: current.id, tanggal: wibDay(-1), topik: 'Koreksi' });
  assert.equal(docs.get(path).topik, 'Koreksi');
  await assert.rejects(() => service.saveSessionToFirestore(asisten, {
    ...inputSesi, id: current.id, tanggal: wibDay(-1), jamMulai: '09:00',
  }), /sebelum hari ini/);
});

test('session start uses the exact WIB minute against a controlled clock', () => {
  const { validateSessionStart } = setup().load('utils/date');
  const now = new Date('2030-01-02T10:00:00+07:00');
  assert.throws(() => validateSessionStart('2030-01-02', '09:59', now), /sudah berlalu/);
  assert.doesNotThrow(() => validateSessionStart('2030-01-02', '10:00', now));
  assert.throws(() => validateSessionStart('2030-01-02', '10:00', new Date(+now + 1)), /sudah berlalu/);
  assert.doesNotThrow(() => validateSessionStart('2030-01-02', '10:01', now));
  assert.doesNotThrow(() => validateSessionStart('2030-01-03', '00:00', now));
  const midnight = new Date('2030-01-03T00:00:00+07:00');
  assert.throws(() => validateSessionStart('2030-01-02', '23:59', midnight), /sebelum hari ini/);
  assert.doesNotThrow(() => validateSessionStart('2030-01-03', '00:00', midnight));
});

test('calendar minimum and session date switch at 00:00 WIB for dates with explicit non-WIB offsets', () => {
  const { getTodayWibDateString, canSelectCalendarDate, validateSessionDate } = setup().load('utils/date');
  const prior = new Date('2026-11-30T08:59:59-08:00');
  const midnight = new Date('2026-11-30T09:00:00-08:00');
  assert.equal(getTodayWibDateString(prior), '2026-11-30');
  assert.equal(getTodayWibDateString(midnight), '2026-12-01');
  assert.equal(canSelectCalendarDate('2026-11-29', '2026-11-30', prior), false);
  assert.equal(canSelectCalendarDate('2026-11-30', '2026-11-30', prior), true);
  assert.equal(canSelectCalendarDate('2026-11-30', '2026-11-30', midnight), false);
  assert.equal(canSelectCalendarDate('2026-11-30', undefined, midnight), true);
  assert.throws(() => validateSessionDate('2026-11-30', midnight), /sebelum hari ini/);
  assert.doesNotThrow(() => validateSessionDate('2026-12-01', midnight));
  assert.doesNotThrow(() => validateSessionDate('2026-12-02', midnight));
});

test('session creation resolves a schedule pinned to the class laboratory in manual room mode', async () => {
  const { docs, service } = setup({
    'classes/kelas-a': { praktikumId: 'praktikum-ppk', labId: 'kelas-a' },
    'laboratories/kelas-a': { courseId: 'praktikum-ppk', aktif: true },
    'schedules/jadwal-other': { classId: 'kelas-a', labId: 'other' },
    'schedules/jadwal-a': { classId: 'kelas-a', labId: 'kelas-a' },
  });
  const saved = await service.saveSessionToFirestore(asisten, { ...inputSesi, scheduleId: undefined });
  assert.equal(docs.get('sessions/' + saved.id).scheduleId, 'jadwal-a');
  assert.equal(docs.get('sessions/' + saved.id).ruang, inputSesi.ruang);
});

test('session creation resolves the exact WIB slot among schedules for the same class and lab', async () => {
  const base = { classId: 'kelas-a', labId: 'lab-a', jamMulai: '10:00', jamSelesai: '12:00' };
  const wednesday = Array.from({ length: 7 }, (_, i) => wibDay(i + 1))
    .find((day) => new Date(day + 'T00:00:00Z').getUTCDay() === 3);
  const { docs, service } = setup({
    'classes/kelas-a': { praktikumId: 'praktikum-ppk', labId: 'lab-a' },
    'laboratories/lab-a': { courseId: 'praktikum-ppk', aktif: true },
    'schedules/sunday': { ...base, hari: 'Minggu', jamMulai: '09:00', jamSelesai: '10:00' },
    'schedules/wednesday-other-time': { ...base, hari: 'Rabu', jamMulai: '13:00', jamSelesai: '15:00' },
    'schedules/wednesday': { ...base, hari: 'Rabu' },
    'schedules/archived': { ...base, hari: 'Rabu', archived: true },
  });
  const input = { ...inputSesi, scheduleId: undefined, labId: 'lab-a', tanggal: wednesday };
  const saved = await service.saveSessionToFirestore(asisten, input);
  assert.equal(docs.get('sessions/' + saved.id).scheduleId, 'wednesday');
  const replacement = { ...input, jamMulai: '11:00' };
  await assert.rejects(service.saveSessionToFirestore(asisten, replacement), (error) => {
    assert.ok(error instanceof service.SessionScheduleChoiceRequired);
    assert.deepEqual(error.schedules.map(({ id }) => id).sort(), ['sunday', 'wednesday', 'wednesday-other-time']);
    return true;
  });
  await assert.rejects(service.saveSessionToFirestore(asisten, { ...input, scheduleId: 'sunday' }), /slot reguler/);
  await assert.rejects(service.saveSessionToFirestore(asisten, { ...replacement, scheduleId: 'archived' }), /jadwal harus aktif/i);
  docs.set('schedules/duplicate', { ...base, hari: 'Rabu' });
  await assert.rejects(service.saveSessionToFirestore(asisten, input), /lebih dari satu jadwal/i);
  assert.equal([...docs.keys()].filter((key) => key.startsWith('sessions/')).length, 1);
  const selected = await service.saveSessionToFirestore(asisten, { ...replacement, scheduleId: 'sunday' });
  assert.equal(docs.get('sessions/' + selected.id).scheduleId, 'sunday');
  await service.saveSessionToFirestore(asisten, { ...replacement, id: selected.id, topik: 'Koreksi topik' });
  assert.equal(docs.get('sessions/' + selected.id).scheduleId, 'sunday');
});

test('replacement session uses the sole eligible schedule and rejects foreign references', async () => {
  const { docs, service } = setup({
    'classes/kelas-a': { praktikumId: 'praktikum-ppk', labId: 'lab-a' },
    'laboratories/lab-a': { courseId: 'praktikum-ppk', aktif: true },
    'laboratories/lab-b': { courseId: 'praktikum-ppk', aktif: true },
    'schedules/regular': { classId: 'kelas-a', labId: 'lab-a', hari: 'Senin', jamMulai: '08:00', jamSelesai: '09:00' },
    'schedules/foreign': { classId: 'kelas-b', labId: 'lab-a' },
    'schedules/wrong-lab': { classId: 'kelas-a', labId: 'lab-b' },
  });
  const input = { ...inputSesi, scheduleId: undefined, labId: 'lab-a' };
  const result = await service.saveSessionToFirestore(asisten, input);
  assert.equal(docs.get('sessions/' + result.id).scheduleId, 'regular');
  for (const scheduleId of ['foreign', 'wrong-lab']) {
    await assert.rejects(service.saveSessionToFirestore(asisten, { ...input, scheduleId }), /jadwal harus aktif/i);
  }
});

test('schedule and session CRUD persist and map labId and geofence snapshot metadata', async () => {
  const { docs, service, emit } = setup({
    'classes/kelas-a': { archived: false, praktikumId: 'praktikum-ppk', labId: 'lab-bd' },
    'schedules/jadwal-a': { classId: 'kelas-a', archived: false },
    'laboratories/lab-bd': { courseId: 'praktikum-ppk', aktif: true },
    'laboratories/lab-jar': { courseId: 'praktikum-ppk', aktif: true },
  }, async (uid, body) => {
    assert.equal(uid, asisten.id);
    assert.equal(body.action, 'save');
    assert.equal(body.classId, 'kelas-a');
    assert.equal(body.labId, 'lab-bd');
    assert.equal(body.jamMulai, '10:00');
    docs.set('schedules/jadwal-lab', { ...body, ruang: 'Lab Basis Data', createdBy: uid });
    return { ...body, id: 'jadwal-lab' };
  });

  const savedSchedule = await service.saveScheduleToFirestore(asisten, {
    kelasId: 'kelas-a',
    hari: 'Rabu',
    jamMulai: '10:00',
    jamSelesai: '12:00',
    ruang: 'Lab Basis Data',
    labId: 'lab-bd',
    topik: 'Normalisasi',
  });
  assert.equal(savedSchedule.labId, 'lab-bd');
  assert.equal(docs.get('schedules/jadwal-lab').labId, 'lab-bd');

  const mappedSchedules = [];
  const noop = () => {};
  service.subscribePracticumRealtime(asisten, {
    onClasses: noop,
    onMembers: noop,
    onSessions: noop,
    onSchedules: (items) => mappedSchedules.push(items),
  });
  emit('schedules', ['schedules/jadwal-lab']);
  assert.equal(mappedSchedules[0][0].labId, 'lab-bd');

  const createdSession = await service.saveSessionToFirestore(asisten, {
    ...inputSesi,
    ruang: 'Lab Basis Data',
    labId: 'lab-bd',
    labNama: 'Lab Basis Data',
    labCoordinates: { latitude: -7.0521, longitude: 110.4402 },
    radiusMeters: 45,
  });
  assert.equal(createdSession.labId, 'lab-bd');
  assert.deepEqual(docs.get('sessions/' + createdSession.id).labCoordinates, {
    latitude: -7.0521,
    longitude: 110.4402,
  });
  assert.equal(docs.get('sessions/' + createdSession.id).radiusMeters, 45);

  const updatedSession = await service.saveSessionToFirestore(asisten, {
    ...inputSesi,
    id: createdSession.id,
    ruang: 'Lab Basis Data Baru',
    labId: 'lab-bd',
    labNama: 'Lab Basis Data Baru',
    labCoordinates: { latitude: -7.053, longitude: 110.441 },
    radiusMeters: 35,
  });
  assert.equal(updatedSession.labId, 'lab-bd');
  assert.equal(docs.get('sessions/' + createdSession.id).labId, 'lab-bd');
  assert.equal(docs.get('sessions/' + createdSession.id).radiusMeters, 35);
  await assert.rejects(service.saveSessionToFirestore(asisten, { ...inputSesi,
    id: createdSession.id, labId: 'lab-jar' }), /sesuai dengan jadwal/);
});

test('an Asprak creates a session for an assigned class in any active lab of the same course', async () => {
  const actor = { id: 'asprak', peran: 'asprak', assignedClassIds: ['kelas-a'] };
  const { docs, service } = setup({
    'classes/kelas-a': { praktikumId: 'course-a', labId: 'old-lab', aktif: true, archived: false },
    'schedules/jadwal-a': { classId: 'kelas-a', labId: 'lab-new', praktikumId: 'course-a' },
    'laboratories/lab-new': { courseId: 'course-a', aktif: true },
    'classAssignments/kelas-a_asprak': { active: true, uid: actor.id, classId: 'kelas-a', courseId: 'course-a' },
  });
  const input = { ...inputSesi, scheduleId: undefined, labId: 'lab-new' };
  const saved = await service.saveSessionToFirestore(actor, input);
  assert.equal(saved.labId, 'lab-new');
  assert.equal(saved.kelasId, 'kelas-a');
  assert.equal(saved.scheduleId, 'jadwal-a');
  docs.get('classAssignments/kelas-a_asprak').active = false;
  await assert.rejects(() => service.saveSessionToFirestore(actor, input), /di luar penugasan/);
  docs.get('laboratories/lab-new').aktif = false;
  await assert.rejects(() => service.saveSessionToFirestore(asisten, input), /laboratorium aktif/);
});

test('a legacy schedule selected by ID resolves its verified class lab without treating the class ID as a lab ID', async () => {
  const actor = { id: 'asprak', peran: 'asprak', assignedClassIds: ['kelas-a'] };
  const { docs, service } = setup({
    'classes/kelas-a': { praktikumId: 'course-a', labId: 'physical-lab', aktif: true, archived: false },
    'schedules/jadwal-a': { classId: 'kelas-a', praktikumId: 'course-a' },
    'laboratories/physical-lab': { courseId: 'course-a', aktif: true },
    'classAssignments/kelas-a_asprak': { active: true, uid: actor.id, classId: 'kelas-a', courseId: 'course-a' },
  });
  const saved = await service.saveSessionToFirestore(actor, { ...inputSesi, labId: 'physical-lab' });
  assert.equal(saved.labId, 'physical-lab');
  assert.equal(saved.scheduleId, 'jadwal-a');
  delete docs.get('classes/kelas-a').labId;
  await assert.rejects(service.saveSessionToFirestore(actor, inputSesi), /jadwal.*laboratorium/i);
});

test('praktikan listener emits both active canonical memberships across courses without duplicate class IDs', () => {
  const refA = 'classMembers/kelas-a_auth-praktikan';
  const refC = 'classMembers/kelas-c_auth-praktikan';
  const { service, docs, emit, listeners } = setup({
    [refC]: { uid: praktikan.id, classId: 'kelas-c', active: true, nama: 'Rey' },
    [refA]: { uid: praktikan.id, classId: 'kelas-a', active: true, nama: 'Rey' },
    'classes/kelas-a': { praktikumId: 'course-a' },
    'classes/kelas-c': { praktikumId: 'course-c' },
    'classMembers/legacy': { uid: praktikan.id, classId: 'legacy', active: true },
    'schedules/a1': { classId: 'kelas-a', labId: 'lab-a' },
    'schedules/a2': { classId: 'kelas-a', labId: 'lab-b' },
    'schedules/c1': { classId: 'kelas-c', labId: 'lab-a' },
    'sessions/a1': { classId: 'kelas-a', labId: 'lab-a' },
    'sessions/a2': { classId: 'kelas-a', labId: 'lab-b' },
    'sessions/c1': { classId: 'kelas-c', labId: 'lab-a' },
  });
  const membersSeen = [];
  const schedulesSeen = [];
  const sessionsSeen = [];
  const noop = () => {};
  service.subscribePracticumRealtime(praktikan, {
    onMembers: (members) => membersSeen.push(members),
    onClasses: noop,
    onSchedules: (records) => schedulesSeen.push(records.map(({ id }) => id)),
    onSessions: (records) => sessionsSeen.push(records.map(({ id }) => id)),
  });
  emit('classMembers', [refC, refA, 'classMembers/legacy', refA]);
  assert.deepEqual(membersSeen.at(-1).map((member) => member.kelasId), ['kelas-a', 'kelas-c']);
  for (const collection of ['schedules', 'sessions']) {
    emit(collection + ':kelas-a', [collection + '/a1', collection + '/a2']);
    emit(collection + ':kelas-c', [collection + '/c1']);
  }
  assert.deepEqual(schedulesSeen.at(-1), ['a1', 'a2', 'c1']);
  assert.deepEqual(sessionsSeen.at(-1), ['a1', 'a2', 'c1']);
  const retained = listeners.get('sessions:kelas-c');
  docs.set(refA, { ...docs.get(refA), active: false });
  emit('classMembers', [refC, refA]);
  assert.equal(listeners.get('sessions:kelas-c'), retained);
  assert.equal(listeners.has('sessions:kelas-a'), false);
  assert.deepEqual(sessionsSeen.at(-1), ['c1']);
});

test('offline membership backfill is idempotent and does not choose a conflicting member', () => {
  const { planMembershipCoordination } = require('../scripts/plan-membership-coordination.cjs');
  const snapshot = {
    classes: { first: { praktikumId: 'a_b' }, second: { praktikumId: 'b' }, parallel: { praktikumId: 'b' } },
    members: {
      first_u: { uid: 'u', classId: 'first', active: true },
      second_u_a: { uid: 'u_a', classId: 'second', active: true },
    },
  };
  const plan = planMembershipCoordination(snapshot);
  assert.deepEqual(plan.writes.map(({ path }) => path).sort(), ['membershipCoordination/u/courses/a_b', 'membershipCoordination/u_a/courses/b']);
  const coordinates = Object.fromEntries(plan.writes.map(({ path, data }) => [path, data]));
  assert.deepEqual(planMembershipCoordination({ ...snapshot, coordinates }), { writes: [], blockers: [], readyForCutover: true });
  snapshot.members.parallel_u_a = { uid: 'u_a', classId: 'parallel', active: true };
  const conflict = planMembershipCoordination({ ...snapshot, coordinates });
  assert.equal(conflict.readyForCutover, false);
  assert.deepEqual(conflict.writes, []);
  assert.deepEqual(conflict.blockers[0].memberIds, ['parallel_u_a', 'second_u_a']);
});

test('cleanup-firestore script plans dummy archival and single-class deduplication cleanly', () => {
  const { isDummyMemberDoc, planClassMembersCleanup } = require('../scripts/cleanup-firestore.cjs');
  assert.equal(isDummyMemberDoc('kelas-a_praktikan-1', { uid: 'praktikan-1', classId: 'kelas-a' }).isDummy, true);
  assert.equal(isDummyMemberDoc('kelas-a_uid123', { uid: 'uid123', classId: 'kelas-a' }).isDummy, false);

  const plan = planClassMembersCleanup([
    { id: 'kelas-a_praktikan-1', data: { uid: 'praktikan-1', classId: 'kelas-a', active: true } },
    { id: 'kelas-b_praktikan-3', data: { uid: 'praktikan-3', classId: 'kelas-b', active: false } },
    { id: 'legacy-wrong-id', data: { uid: 'uid-rey', classId: 'kelas-a', active: true } },
    { id: 'kelas-c_uid-rey', data: { uid: 'uid-rey', classId: 'kelas-c', active: true } },
    { id: 'kelas-a_uid-rey', data: { uid: 'uid-rey', classId: 'kelas-a', active: true } },
  ]);

  assert.deepEqual(plan.dummyActions.map((d) => d.id), ['kelas-a_praktikan-1', 'legacy-wrong-id']);
  assert.deepEqual(plan.kept.map((k) => k.id), ['kelas-a_uid-rey']);
  assert.deepEqual(plan.duplicateActions.map((d) => d.id), ['kelas-c_uid-rey']);

  const scopedPlan = planClassMembersCleanup(
    [
      { id: 'kelas-a_uid-rey', data: { uid: 'uid-rey', classId: 'kelas-a', active: true } },
      { id: 'kelas-b_uid-rey', data: { uid: 'uid-rey', classId: 'kelas-b', active: true } },
      { id: 'kelas-so_uid-rey', data: { uid: 'uid-rey', classId: 'kelas-so', active: true } },
    ],
    {
      'kelas-a': { praktikumId: 'praktikum-ppk' },
      'kelas-b': { praktikumId: 'praktikum-ppk' },
      'kelas-so': { praktikumId: 'praktikum-so' },
    },
  );
  assert.deepEqual(scopedPlan.kept.map((k) => k.id).sort(), ['kelas-a_uid-rey', 'kelas-so_uid-rey']);
  assert.deepEqual(scopedPlan.duplicateActions.map((d) => d.id), ['kelas-b_uid-rey']);
});

test('firestore.rules whitelists the physical lab fields and separates time validation from metadata edits', () => {
  const rulesText = fs.readFileSync(path.resolve('firestore.rules'), 'utf8');
  const editMatch = rulesText.match(/function editSesiValid\(kelas\)\s*\{[\s\S]*?\n\s{6}\}/);
  assert.ok(editMatch, 'editSesiValid function must exist');
  const body = editMatch[0];
  const whitelists = body.match(/changes\.hasOnly\(\[[\s\S]*?\]\)/g) || [];
  assert.equal(whitelists.length, 1);
  assert.match(body, /!timeChanged.*\|\|/);
  for (const wl of whitelists) {
    assert.ok(wl.includes("'labId'"), `Missing labId in ${wl}`);
    assert.ok(wl.includes("'labCoordinates'"), `Missing labCoordinates in ${wl}`);
    assert.ok(wl.includes("'radiusMeters'"), `Missing radiusMeters in ${wl}`);
  }
});

test('remote initial state excludes demo records while local state uses the dummy seed', () => {
  const source = fs.readFileSync(path.resolve('src/store/app-context.tsx'), 'utf8');
  assert.match(source, /useReducer\(appReducer, isRemote \? remoteInitialState : initialState\)/);
  const remote = source.match(/const remoteInitialState: AppState = \{([\s\S]*?)\n\};/);
  assert.ok(remote);
  for (const collection of ['pengguna', 'kelas', 'jadwal', 'sesi', 'presensi']) {
    assert.match(remote[1], new RegExp(collection + ': \\[\\]'));
  }
});
