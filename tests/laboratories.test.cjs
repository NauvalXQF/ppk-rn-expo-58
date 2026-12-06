const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { test } = require('node:test');
const { setImmediate: flushAsyncWork } = require('node:timers/promises');
const { randomUUID } = require('node:crypto');
const { runInThisContext } = require('node:vm');
const ts = require('typescript');

function loadMapsSource(name, runtimeModules = {}) {
  const file = resolve('src', /\.tsx?$/.test(name) ? name : `${name}.ts`);
  const code = ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const module = { exports: {} };
  const requireSource = (id) => runtimeModules[id] ?? (id === '@/services/scheduleApi' ? {} : require(id));
  runInThisContext(`(function(module, exports, require, __DEV__) { ${code}\n })`, { filename: file })(
    module, module.exports, requireSource, false,
  );
  return module.exports;
}

function jsxElements(node) {
  if (Array.isArray(node)) return node.flatMap(jsxElements);
  return node?.props ? [node, ...jsxElements(node.props.children)] : [];
}

const laboratories = loadMapsSource('services/maps/laboratories');
const labActivity = loadMapsSource('services/maps/labActivity');
const protocol = loadMapsSource('features/maps/mapProtocol', { '../../services/maps/laboratories': laboratories });
const { activeLaboratories, readLaboratory, selectLaboratories, validateLaboratory } = laboratories;
const { getLabActivities, parseActivityTime } = labActivity;

const lab = {
  id: 'lab-a', nama: 'Lab A', kode: 'A', gedung: 'Gedung A',
  latitude: -7.052, longitude: 110.44, radiusMeters: 30, kapasitas: 24, aktif: true,
};

test('regular schedule room follows the active master by ID and preserves legacy and archive snapshots', () => {
  const schedule = { labId: lab.id, ruang: 'Nama ketika jadwal dibuat' };
  const master = [{ ...lab, nama: 'Nama baru A' }, { ...lab, id: 'lab-b', nama: 'Nama lab lain' }];
  assert.equal(laboratories.resolveScheduleRoom(schedule, master), 'Nama baru A');
  assert.equal(laboratories.resolveScheduleRoom(schedule, [{ ...master[0], nama: 'Nama terbaru' }]), 'Nama terbaru');
  assert.equal(laboratories.resolveScheduleRoom({ ...schedule, archived: true }, master), schedule.ruang);
  assert.equal(laboratories.resolveScheduleRoom({ ruang: schedule.ruang }, master), schedule.ruang);
  assert.equal(laboratories.resolveScheduleRoom(schedule, [master[1]]), schedule.ruang);
  assert.equal(laboratories.resolveScheduleRoom(schedule, [{ ...master[0], aktif: false }]), schedule.ruang);
  assert.equal(schedule.ruang, 'Nama ketika jadwal dibuat');
});

test('schedule and session forms discard previous and late validation errors across navigation', () => {
  const version = { current: 0 };
  let message = null;
  const { usePracticumFormError } = loadMapsSource('features/practicum/usePracticumFormError', {
    react: { useRef: () => version, useState: () => [message, (next) => { message = next; }] },
  });
  const scheduleForm = usePracticumFormError();
  const scheduleSave = scheduleForm.reset();
  scheduleForm.report(scheduleSave, new Error('Jadwal bentrok'));
  assert.equal(usePracticumFormError().message, 'Jadwal bentrok');
  scheduleForm.reset();
  const sessionForm = usePracticumFormError();
  assert.equal(sessionForm.message, null);
  const sessionSave = sessionForm.reset();
  scheduleForm.report(scheduleSave, new Error('Respons jadwal terlambat'));
  assert.equal(usePracticumFormError().message, null);
  sessionForm.report(sessionSave, new Error('Waktu sesi salah'));
  assert.equal(usePracticumFormError().message, 'Waktu sesi salah');
  sessionForm.reset();
  assert.equal(usePracticumFormError().message, null);
  assert.equal(sessionForm.isCurrent(sessionSave), false);
});

const rulesPort = Number(process.env.PPK_RULES_EMULATOR_PORT);
test('laboratory master and session synchronization preserve Rules and report commit boundaries', {
  skip: !rulesPort && 'Set PPK_RULES_EMULATOR_PORT to the local Rules emulator',
}, async (t) => {
  const firestore = require('firebase/firestore');
  const { initializeApp, deleteApp } = require('firebase/app');
  const { doc, setDoc, updateDoc, getDocFromServer } = firestore;
  const prefix = randomUUID();
  const fixtures = [];
  const clients = [];
  t.after(async () => {
    try {
      if (fixtures.length) {
        const batch = firestore.writeBatch(clients[0].db);
        fixtures.forEach((ref) => batch.delete(ref));
        await batch.commit();
      }
    } finally {
      await Promise.all(clients.map(async ({ app, db }) => {
        await firestore.terminate(db);
        await deleteApp(app);
      }));
    }
  });
  function client(mockUserToken) {
    const app = initializeApp({ projectId: 'demo-ppk-rules' }, randomUUID());
    const db = firestore.getFirestore(app);
    firestore.connectFirestoreEmulator(db, '127.0.0.1', rulesPort, { mockUserToken });
    clients.push({ app, db });
    return db;
  }
  const actor = { uid: prefix, role: 'aslab' };
  const admin = client('owner');
  const db = client({ sub: actor.uid });
  const student = client({ sub: prefix + '-student' });
  const service = (database, overrides = {}) => loadMapsSource('services/maps/laboratoryService', {
    'firebase/firestore': { ...firestore, ...overrides },
    '@/config/firebase': { getFirebaseDb: () => database },
    './laboratories': laboratories,
  });
  const courseId = prefix + '-course';
  const labId = prefix + '-lab';
  const master = doc(admin, 'laboratories', labId);
  const read = async (ref) => (await getDocFromServer(ref)).data();
  async function seed(ref, data) {
    fixtures.push(ref);
    await setDoc(ref, data);
  }
  await seed(doc(admin, 'users', actor.uid), { role: 'aslab' });
  await seed(doc(admin, 'users', prefix + '-student'), { role: 'praktikan' });
  await seed(doc(admin, 'courses', courseId), { nama: 'Kursus', kode: 'T', aktif: true });

  await t.test('concurrent course creation cannot overwrite a course selected from the same catalog', async () => {
    const nama = 'Concurrent course ' + prefix;
    const inputs = [{ nama, kode: 'A-' + prefix }, { nama, kode: 'B-' + prefix }];
    const id = laboratories.buildCourseId(nama, inputs[0].kode);
    fixtures.push(doc(admin, 'courses', id));
    let releaseCatalog;
    const bothRead = new Promise((resolve) => { releaseCatalog = resolve; });
    let catalogReads = 0;
    const overrides = {
      async getDocsFromServer(ref) {
        const snapshot = await firestore.getDocsFromServer(ref);
        if (++catalogReads === 2) releaseCatalog();
        await bothRead;
        return snapshot;
      },
    };
    const results = await Promise.allSettled([
      service(db, overrides).saveCourseToFirestore(actor, inputs[0]),
      service(client({ sub: actor.uid }), overrides).saveCourseToFirestore(actor, inputs[1]),
    ]);
    const winner = results.find((result) => result.status === 'fulfilled');
    const loser = results.find((result) => result.status === 'rejected');
    assert.equal(winner?.value.id, id);
    assert.match(loser?.reason.message ?? '', /ID mata kuliah sudah terdaftar/);
    assert.equal((await read(doc(admin, 'courses', id))).kode, winner.value.kode);
  });

  await t.test('class creation requires an active course while existing classes can be archived', async () => {
    const inactive = prefix + '-inactive';
    const missing = prefix + '-missing';
    await seed(doc(admin, 'courses', inactive), { nama: 'Kursus nonaktif', kode: 'I', aktif: false });
    const activeClass = doc(db, 'classes', prefix + '-active-class');
    const inactiveClass = doc(db, 'classes', prefix + '-inactive-class');
    const data = (praktikumId) => ({ nama: 'Kelas', praktikumId });
    fixtures.push(doc(admin, 'classes', activeClass.id));
    await setDoc(activeClass, data(courseId));
    await assert.rejects(setDoc(inactiveClass, data(inactive)), { code: 'permission-denied' });
    await assert.rejects(setDoc(inactiveClass, data(missing)), { code: 'permission-denied' });
    await seed(doc(admin, 'classes', inactiveClass.id), data(inactive));
    assert.equal((await read(inactiveClass)).praktikumId, inactive);
    await updateDoc(inactiveClass, { archived: true });
    assert.equal((await read(inactiveClass)).archived, true);
  });
  await seed(master, { ...lab, id: labId, courseId });
  const input = { ...lab, nama: 'Lab baru', radiusMeters: 42 };
  const { saveLaboratory } = service(db);
  assert.deepEqual(await saveLaboratory(actor, input, labId), { status: 'SAVED', laboratoryId: labId, updatedSessions: 0 });
  assert.equal((await read(master)).radiusMeters, 42);
  const sessions = [];
  for (let i = 0; i < 17; i++) {
    const id = prefix + '-' + String(i).padStart(2, '0');
    const classId = id + '-class';
    const scheduleId = id + '-schedule';
    const ref = doc(admin, 'sessions', id);
    await seed(doc(admin, 'classes', classId), { nama: 'Kelas', praktikumId: courseId, aktif: true });
    await seed(doc(admin, 'schedules', scheduleId), { classId, labId, praktikumId: courseId });
    await seed(ref, { classId, scheduleId, labId, courseId, status: 'closed', openedAt: null, closedAt: null, topik: 'Topik', ruang: 'Awal' });
    sessions.push(ref);
    if (i === 0) {
      const single = await saveLaboratory(actor, input, labId);
      assert.equal(single.status, 'SAVED');
      assert.equal(single.updatedSessions, 1);
      await updateDoc(doc(admin, 'schedules', scheduleId), { labId: 'different-lab' });
      const blocked = await saveLaboratory(actor, { ...input, radiusMeters: 41 }, labId);
      assert.equal(blocked.status, 'SAVED_WITH_SYNC_ERROR');
      assert.equal(blocked.error.code, 'permission-denied');
      assert.equal(blocked.updatedSessions, 0);
      assert.equal((await read(master)).radiusMeters, 41);
      assert.equal((await read(ref)).radiusMeters, 42);
      await updateDoc(doc(admin, 'schedules', scheduleId), { labId });
    }
  }
  // Exercise the maximum-sized baseline batch with distinct class and schedule references.
  const first = await saveLaboratory(actor, { ...input, radiusMeters: 43 }, labId);
  assert.equal(first.status, 'SAVED');
  assert.equal((await read(sessions[16])).radiusMeters, 43);
  await updateDoc(doc(admin, 'schedules', (await read(sessions[16])).scheduleId), { labId: 'different-lab' });
  const partial = await saveLaboratory(actor, { ...input, radiusMeters: 44 }, labId);
  assert.equal(partial.status, 'SAVED_WITH_SYNC_ERROR');
  assert.equal(partial.error.code, 'permission-denied');
  assert.equal(partial.error.stage, 'sessions-commit');
  assert.ok(partial.updatedSessions > 0);
  assert.equal((await read(master)).radiusMeters, 44);
  assert.equal((await read(sessions[0])).radiusMeters, 44);
  assert.equal((await read(sessions[16])).radiusMeters, 43);
  const denied = await service(student).saveLaboratory(actor, { ...input, radiusMeters: 45 }, labId);
  assert.equal(denied.status, 'FAILED');
  assert.equal(denied.cause.code, 'permission-denied');
  assert.equal((await read(master)).radiusMeters, 44);
  const queryError = Object.assign(new Error('offline'), { code: 'unavailable' });
  const queryFailure = await service(db, { getDocsFromServer: async () => { throw queryError; } })
    .saveLaboratory(actor, { ...input, radiusMeters: 45 }, labId);
  assert.deepEqual(queryFailure, {
    status: 'SAVED_WITH_SYNC_ERROR', laboratoryId: labId, updatedSessions: 0,
    error: { stage: 'sessions-query', code: 'unavailable', cause: queryError },
  });
  assert.equal((await read(master)).radiusMeters, 45);
  assert.equal((await read(sessions[16])).radiusMeters, 43);
  const retry = service(db).retryLaboratorySynchronization;
  await updateDoc(doc(admin, 'schedules', (await read(sessions[16])).scheduleId), { labId });
  await updateDoc(master, { radiusMeters: 46 });
  await updateDoc(sessions[0], { archived: true });
  await updateDoc(sessions[1], { closedAt: new Date() });
  await updateDoc(sessions[2], { openedAt: new Date(), gracePeriodMinutes: 5 });
  await updateDoc(master, { gracePeriodMinutes: 10 });
  assert.equal((await retry(actor, labId)).status, 'SAVED');
  assert.equal((await read(sessions[0])).radiusMeters, 44);
  assert.equal((await read(sessions[1])).radiusMeters, 44);
  assert.equal((await read(sessions[2])).gracePeriodMinutes, 5);
  assert.equal((await read(sessions[16])).radiusMeters, 46);
  assert.equal((await read(sessions[16])).gracePeriodMinutes, 10);
  assert.equal((await retry(actor, labId)).updatedSessions, 0);
});

test('Asprak dialog keeps assignment commits distinct from reload failures and blocks duplicate submits', async () => {
  const state = [];
  const effects = new Map();
  const freshEffects = [];
  let cursor = 0;
  let reloadFails = false;
  let mutationFails = false;
  let assigned = false;
  let assignments = 0;
  let revokes = 0;
  let provisions = 0;
  let confirmMutation;
  const messages = [];
  const asprak = { id: 'class-asprak', uid: 'asprak', nama: 'Asprak', email: 'asprak@example.test', nip: '123' };
  const { ManageAsprakModal } = loadMapsSource('features/aslab/ManageAsprakModal.tsx', {
    react: {
      useState(initial) {
        const i = cursor++;
        if (!(i in state)) state[i] = initial;
        return [state[i], (value) => { state[i] = typeof value === 'function' ? value(state[i]) : value; }];
      },
      useRef: (current) => state[cursor++] ??= { current },
      useMemo: (factory) => factory(),
      useCallback: (fn, deps) => {
        const i = cursor++;
        const old = state[i];
        if (!old || deps.some((dep, index) => dep !== old.deps[index])) state[i] = { fn, deps };
        return state[i].fn;
      },
      useEffect(effect, deps) {
        const i = cursor++;
        const old = effects.get(i);
        if (old && deps.every((dep, index) => dep === old.deps[index])) return;
        freshEffects.push(() => {
          old?.cleanup?.();
          effects.set(i, { deps, cleanup: effect() });
        });
      },
    },
    'react-native': { StyleSheet: { create: (styles) => styles }, View: 'view', Text: 'text', Modal: 'modal',
      Pressable: 'pressable', TouchableOpacity: 'touchable', ActivityIndicator: 'spinner', ScrollView: 'scroll' },
    '@/components/ui/AppButton': { AppButton: 'button' },
    '@/components/ui/AppIcon': { AppIcon: 'icon' },
    '@/components/ui/FilterChip': { FilterChip: 'chip' },
    '@/components/ui/FormField': { FormField: 'field' },
    '@/components/ui/InfoBanner': { InfoBanner: 'banner' },
    '@/constants/theme': { Colors: {}, FontFamily: {}, FontSize: {}, Radius: {}, Spacing: {} },
    '@/services/aslab/labAssignmentService': {
      provisionSingleAsprak: async () => {
        provisions++;
        return { account: asprak, created: true, activationEmailFailed: false };
      },
      fetchActiveClasses: async () => [{ id: 'class', nama: 'Kelas', courseId: 'course' }],
      fetchAvailableAspraks: async (serverOnly) => {
        assert.equal(serverOnly, true);
        return [asprak];
      },
      fetchClassAspraks: async (_classId, serverOnly) => {
        assert.equal(serverOnly, true);
        if (reloadFails) throw Object.assign(new Error('permission-denied'), { code: 'permission-denied' });
        return assigned ? [asprak] : [];
      },
      assignSingleAsprakToClass: async () => {
        assignments++;
        if (mutationFails) throw new Error('Scope ditolak');
        await new Promise((resolve) => { confirmMutation = resolve; });
        assigned = true;
      },
      unassignAsprakFromClass: async () => { revokes++; assigned = false; },
    },
  });
  const props = { visible: true, courseId: 'course', actor: { role: 'aslab' }, onSuccess: (message) => messages.push(message) };
  function render() {
    cursor = 0;
    const root = ManageAsprakModal(props);
    const elements = jsxElements(root.type(root.props));
    freshEffects.splice(0).forEach((run) => run());
    return elements;
  }
  const button = (label) => render().find((node) => node.type === 'button' && node.props.label === label);
  const banner = (tone) => render().find((node) => node.type === 'banner' && node.props.tone === tone);
  render();
  await flushAsyncWork();
  render();
  await flushAsyncWork();

  mutationFails = true;
  await button('Tugaskan').props.onPress();
  assert.match(banner('danger').props.message, /Scope ditolak/);
  assert.equal(assigned, false);
  assert.deepEqual(messages, []);

  mutationFails = false;
  reloadFails = true;
  const submit = button('Tugaskan').props.onPress;
  const pending = submit();
  await submit();
  assert.equal(assignments, 2);
  confirmMutation();
  await pending;
  assert.equal(assigned, true);
  assert.match(banner('warning').props.message, /berhasil ditugaskan.*belum dapat diperbarui/);
  assert.equal(button('Tugaskan'), undefined);
  assert.equal(button('Copot'), undefined);
  assert.deepEqual(messages, []);
  reloadFails = false;
  button('Muat ulang daftar Asprak').props.onPress();
  await flushAsyncWork();
  assert.equal(assignments, 2);

  reloadFails = true;
  await button('Copot').props.onPress();
  assert.equal(assigned, false);
  assert.match(banner('warning').props.message, /dicopot.*belum dapat diperbarui/);
  assert.equal(button('Copot'), undefined);
  reloadFails = false;
  button('Muat ulang daftar Asprak').props.onPress();
  await flushAsyncWork();
  assert.equal(revokes, 1);
  const successful = button('Tugaskan').props.onPress();
  confirmMutation();
  await successful;
  assert.equal(messages.length, 1);
  assert.ok(button('Copot'));
  button('Buat akun Asprak').props.onPress();
  mutationFails = true;
  const create = button('Simpan akun dan tugaskan').props.onPress;
  create();
  create();
  await flushAsyncWork();
  assert.equal(provisions, 1);
  assert.match(banner('warning').props.message, /Akun Asprak berhasil dibuat.*belum berhasil/);
  mutationFails = false;
  button('Ulangi penugasan kelas').props.onPress();
  confirmMutation();
  await flushAsyncWork();
  assert.equal(provisions, 1);
  assert.match(messages.at(-1), /Akun Asprak berhasil dibuat.*ditugaskan/);
});

test('validates latitude and longitude inclusively and rejects non-finite or nonnumeric coordinates', () => {
  for (const [latitude, longitude] of [[-90, -180], [90, 180], [0, 0]]) {
    assert.equal(validateLaboratory({ ...lab, latitude, longitude }), null);
  }
  for (const latitude of [-90.001, 90.001, NaN, Infinity, '0']) {
    assert.match(validateLaboratory({ ...lab, latitude }), /Latitude/);
  }
  for (const longitude of [-180.001, 180.001, NaN, -Infinity]) {
    assert.match(validateLaboratory({ ...lab, longitude }), /longitude/);
  }
});

test('validates radius inclusively and rejects empty or invalid laboratory fields', () => {
  for (const radiusMeters of [10, 30, 500]) {
    assert.equal(validateLaboratory({ ...lab, radiusMeters }), null);
  }
  for (const radiusMeters of [9.99, 500.01, '', NaN, Infinity]) {
    assert.match(validateLaboratory({ ...lab, radiusMeters }), /Radius/);
  }
  assert.match(validateLaboratory({ ...lab, nama: '  ' }), /nama/);
  assert.match(validateLaboratory({ ...lab, kapasitas: -1 }), /Kapasitas/);
});

test('reads only valid records, displays active labs, and never substitutes mock for existing documents', () => {
  const archived = { ...lab, id: 'lab-b', aktif: false };
  const mock = [{ ...lab, id: 'mock' }];
  assert.deepEqual(readLaboratory('lab-a', lab), lab);
  assert.equal(readLaboratory('lab-a', {}), null);
  assert.equal(readLaboratory('lab-a', null), null);
  assert.equal(readLaboratory('other', lab), null);
  assert.equal(readLaboratory('lab-a', { ...lab, aktif: 'true' }), null);
  assert.equal(readLaboratory('lab-a', { ...lab, latitude: 100 }), null);
  assert.deepEqual(activeLaboratories([lab, archived]), [lab]);
  assert.deepEqual(activeLaboratories([]), []);
  assert.deepEqual(selectLaboratories(0, [], mock), mock);
  assert.deepEqual(selectLaboratories(0, [], []), []);
  assert.deepEqual(selectLaboratories(2, [lab, archived], mock), [lab, archived]);
  assert.deepEqual(selectLaboratories(1, [], mock), []);
});

const now = new Date(2026, 10, 19, 10).getTime();
const hour = 60 * 60 * 1000;
function session(id, status, start, end, extra = {}) {
  return { id, labId: 'lab-a', classId: 'kelas-a', status, start, end, ...extra };
}

test('picks an open session ahead of an in-window planned session and excludes completed sessions', () => {
  const planned = session('planned', 'dijadwalkan', now - hour, now + hour);
  const opened = session('opened', 'dibuka', now - 2 * hour, now - hour);
  const closed = session('closed', 'ditutup', now - hour, now + hour);
  const otherLab = session('other', 'dibuka', now, now + hour, { labId: 'lab-b' });
  const activity = getLabActivities([planned, opened, closed, otherLab], [], now);
  assert.equal(activity.get('lab-a').ongoing.id, 'opened');
  assert.equal(activity.get('lab-b').ongoing.id, 'other');
  assert.equal(getLabActivities([planned, closed], [], now).get('lab-a').ongoing.id, 'planned');
  const afterClose = getLabActivities([planned, closed], [], now + hour).get('lab-a');
  assert.equal(afterClose.ongoing, undefined);
  assert.equal(afterClose.lastCompleted.id, 'closed');
  assert.equal(getLabActivities([closed], [], now).size, 0);
  assert.equal(getLabActivities([], [], now).size, 0);
});

test('combines sessions and schedules without duplicating a materialized slot and returns the next three', () => {
  const sessions = [
    session('later', 'dijadwalkan', now + 5 * hour, now + 6 * hour),
    session('first', 'dijadwalkan', now + hour, now + 2 * hour, { scheduleId: 'concrete' }),
    session('third', 'dijadwalkan', now + 3 * hour, now + 4 * hour),
    session('past', 'dijadwalkan', now - 2 * hour, now - hour),
    session('closed', 'ditutup', now + hour, now + 2 * hour),
    session('unlinked', 'dijadwalkan', now + hour, now + 2 * hour, { labId: '' }),
  ];
  const schedules = [
    { id: 'second', labId: 'lab-a', classId: 'kelas-a', start: now + 2 * hour, end: now + 3 * hour },
    { id: 'concrete', labId: 'lab-a', classId: 'kelas-a', start: now + hour, end: now + 2 * hour },
    { id: 'weekly', labId: 'lab-b', classId: 'kelas-a', weekday: new Date(now).getDay(), startTime: '09:00', endTime: '10:00' },
    { id: 'tomorrow', labId: 'lab-c', classId: 'kelas-a', weekday: new Date(2026, 10, 20).getDay(), startTime: '09:00', endTime: '10:00' },
  ];
  const activity = getLabActivities(sessions, schedules, now);
  assert.deepEqual(activity.get('lab-a').upcoming.map(({ id }) => id), ['first', 'second', 'third']);
  assert.equal(activity.has('lab-b'), false);
  assert.equal(activity.get('lab-c').upcoming[0].start, new Date(2026, 10, 20, 9).getTime());
  const midnight = new Date(2026, 10, 21).getTime();
  assert.equal(getLabActivities([session('outside', 'dijadwalkan', midnight, midnight + hour)], [], now).size, 0);
});

test('a session from another class does not suppress a linked upcoming schedule', () => {
  const schedule = { id: 'shared', labId: 'lab-a', classId: 'kelas-a', start: now + hour, end: now + 2 * hour };
  const foreignSession = session('foreign', 'dijadwalkan', schedule.start, schedule.end, {
    scheduleId: schedule.id, classId: 'kelas-b', labId: 'lab-b',
  });
  const result = getLabActivities([foreignSession], [schedule], now);
  assert.deepEqual(result.get('lab-a')?.upcoming, [schedule]);
  assert.equal(result.get('lab-b')?.upcoming[0].id, foreignSession.id);
});

test('accepts Sprint 2 local session datetime and rejects malformed dates and times', () => {
  assert.equal(parseActivityTime('2026-11-19T10:00:00'), now);
  assert.equal(parseActivityTime('2026-11-19T10:00:00+07:00'), Date.UTC(2026, 10, 19, 3));
  assert.ok(Number.isNaN(parseActivityTime('2026-02-30T10:00:00')));
  assert.ok(Number.isNaN(parseActivityTime('2026-11-19T24:00:00')));
  assert.ok(Number.isNaN(parseActivityTime('10:00')));
  assert.ok(Number.isNaN(parseActivityTime(Number.MAX_SAFE_INTEGER)));
});

test('removes a late location subscription after backgrounding and the next watcher on tab cleanup', async () => {
  let cleanEffect;
  let changeAppState;
  let removedAppListener = 0;
  let removedWatchers = 0;
  const pending = [];
  const reported = [];
  let reportPosition;
  const { useUserLocation } = loadMapsSource('features/maps/useUserLocation', {
    '@/services/maps/laboratories': laboratories,
    react: {
      useEffect: (setup) => { cleanEffect = setup(); },
      useRef: (current) => ({ current }),
      useState: (initial) => [initial, (state) => reported.push(state)],
    },
    'react-native': {
      AppState: {
        currentState: 'active',
        addEventListener: (_event, callback) => {
          changeAppState = callback;
          return { remove: () => removedAppListener++ };
        },
      },
      Platform: { OS: 'android' },
    },
    'expo-location': {
      Accuracy: { Balanced: 3 },
      getForegroundPermissionsAsync: async () => ({ granted: true }),
      hasServicesEnabledAsync: async () => true,
      watchPositionAsync: (_options, callback) => {
        reportPosition = callback;
        return new Promise((resolve) => pending.push(resolve));
      },
    },
  });
  const subscription = { remove: () => removedWatchers++ };

  useUserLocation(true);
  try {
    await flushAsyncWork();
    assert.equal(pending.length, 1);
    reportPosition({ coords: { latitude: NaN, longitude: 110.44 } });
    assert.equal(reported.at(-1).status, 'searching');
    reportPosition({ coords: { latitude: 0, longitude: 0 } });
    assert.equal(reported.at(-1).status, 'located');
    changeAppState('background');
    pending[0](subscription);
    await flushAsyncWork();
    assert.equal(removedWatchers, 1);
    changeAppState('active');
    await flushAsyncWork();
    assert.equal(pending.length, 2);
    pending[1](subscription);
    await flushAsyncWork();
  } finally {
    cleanEffect();
  }
  assert.equal(removedWatchers, 2);
  assert.equal(removedAppListener, 1);
});

test('does not start lab or activity subscriptions while the map tab is unfocused', () => {
  const subscriptions = [];
  const cleanups = [];
  const stopped = [];
  const updates = [];
  const callbacks = {};
  const subscribe = (name) => (...args) => {
    subscriptions.push(name);
    callbacks[name] = args;
    return () => stopped.push(name);
  };
  const { useLaboratoryData, useMapsActivity } = loadMapsSource('features/maps/useMapsData', {
    react: {
      useEffect: (setup) => cleanups.push(setup()),
      useMemo: (compute) => compute(),
      useState: (initial) => [typeof initial === 'function' ? initial() : initial, (state) => updates.push(state)],
    },
    '@/services/maps/laboratoryService': { subscribeLaboratories: subscribe('laboratories') },
    '@/services/maps/labActivity': { getLabActivities },
    '@/services/maps/labActivityService': {
      subscribeActiveClassIds: subscribe('membership'),
      subscribeLabActivity: subscribe('activity'),
    },
  });
  try {
    useLaboratoryData(false);
    useMapsActivity('assistant', true, false);
    useMapsActivity('student', false, false);
    assert.deepEqual(subscriptions, []);
    useLaboratoryData(true);
    useMapsActivity('assistant', true, true);
    useMapsActivity('student', false, true);
    assert.deepEqual(subscriptions, ['laboratories', 'activity', 'membership']);
    callbacks.activity[1].onError({ code: 'permission-denied' });
    assert.match(updates.at(-1).entries[0].error, /ditolak Firestore/);
  } finally {
    cleanups.forEach((cleanup) => cleanup?.());
  }
  assert.deepEqual(stopped, ['laboratories', 'activity', 'membership']);
  updates.length = 0;
  callbacks.laboratories[0]({ laboratories: [] });
  callbacks.membership[1](['kelas-a']);
  callbacks.activity[1].onError(new Error('late callback'));
  assert.deepEqual(updates, []);
});

test('activity replaces scoped listeners when membership, focus, or account changes', () => {
  const state = [];
  const memo = [];
  const effects = [];
  const memberships = [];
  const subscriptions = [];
  let index = 0;
  let effectsToRun;
  const sameDeps = (a, b) => a?.length === b.length && b.every((value, i) => Object.is(value, a[i]));
  const { useMapsActivity: renderMapsActivity } = loadMapsSource('features/maps/useMapsData', {
    react: {
      useState: (initial) => {
        const slot = index++;
        if (!(slot in state)) state[slot] = typeof initial === 'function' ? initial() : initial;
        return [state[slot], (next) => { state[slot] = typeof next === 'function' ? next(state[slot]) : next; }];
      },
      useMemo: (compute, deps) => {
        const slot = index++;
        if (!sameDeps(memo[slot]?.deps, deps)) memo[slot] = { deps, value: compute() };
        return memo[slot].value;
      },
      useEffect: (setup, deps) => {
        const slot = index++;
        if (!sameDeps(effects[slot]?.deps, deps)) effectsToRun.push(() => {
          effects[slot]?.cleanup?.();
          effects[slot] = { deps, cleanup: setup() };
        });
      },
    },
    '@/services/maps/laboratoryService': {},
    '@/services/maps/labActivity': { getLabActivities },
    '@/services/maps/labActivityService': {
      subscribeActiveClassIds: (uid, emit) => {
        const item = { uid, emit, stopped: false };
        memberships.push(item);
        return () => { item.stopped = true; };
      },
      subscribeLabActivity: (classId, callbacks) => {
        const item = { classId, callbacks, stopped: false };
        subscriptions.push(item);
        return () => { item.stopped = true; };
      },
    },
  });
  function render(uid = 'student', focused = true) {
    index = 0;
    effectsToRun = [];
    const result = renderMapsActivity(uid, false, focused);
    effectsToRun.forEach((run) => run());
    return result;
  }

  try {
    assert.equal(render().loading, true);
    assert.equal(subscriptions.length, 0);
    memberships[0].emit(['kelas-a']);
    render();
    const first = subscriptions[0];
    assert.equal(first.classId, 'kelas-a');
    const start = Date.now() - hour;
    first.callbacks.onSessions({ items: [session('real', 'dibuka', start, start + hour)], fromCache: false });
    first.callbacks.onSchedules({ items: [], fromCache: false });
    assert.equal(render().activities.get(lab.id).ongoing.id, 'real');
    const nextStart = Date.now() + hour;
    first.callbacks.onSchedules({
      items: [{ id: 'next', classId: 'kelas-a', labId: lab.id, start: nextStart, end: nextStart + hour }],
      fromCache: false,
    });
    assert.equal(render().activities.get(lab.id).upcoming[0].id, 'next');
    first.callbacks.onSessions({
      items: [session('real', 'ditutup', start, start + hour, { closedTime: Date.now() })], fromCache: false,
    });
    const closed = render().activities.get(lab.id);
    assert.equal(closed.ongoing, undefined);
    assert.equal(closed.lastCompleted.id, 'real');
    first.callbacks.onSchedules({ items: [], fromCache: false });
    assert.deepEqual(render().activities.get(lab.id).upcoming, []);
    memberships[0].emit(['kelas-a']);
    render();
    assert.equal(subscriptions.length, 1);

    memberships[0].emit([]);
    assert.equal(render().activities.size, 0);
    assert.equal(first.stopped, true);
    memberships[0].emit(['kelas-a']);
    assert.equal(render().activities.size, 0);
    const second = subscriptions[1];
    first.callbacks.onSessions({ items: [session('late', 'dibuka', start, start + hour)], fromCache: false });
    assert.equal(render().activities.size, 0);

    assert.equal(render('student', false).activities.size, 0);
    assert.equal(second.stopped, true);
    assert.equal(memberships[0].stopped, true);
    assert.equal(render().loading, true);
    assert.equal(subscriptions.length, 2);
    assert.equal(memberships[1].uid, 'student');
    memberships[1].emit(['kelas-a']);
    render();
    assert.equal(subscriptions.length, 3);

    assert.equal(render('other').activities.size, 0);
    assert.equal(subscriptions[2].stopped, true);
    assert.equal(subscriptions.length, 3);
    assert.equal(memberships[1].stopped, true);
    assert.equal(memberships[2].uid, 'other');
  } finally {
    effects.forEach((effect) => effect.cleanup?.());
  }
});

test('the native map entry defers load failures to the render boundary', async () => {
  const moduleError = new Error('RNCWebViewModule could not be found');
  const loaders = [];
  const entries = loadMapsSource('features/maps/LaboratoryMap.native.tsx', {
    react: { ...require('react'), lazy: (load) => { loaders.push(load); return 'lazy'; } },
    'react-native': { StyleSheet: { create: (styles) => styles }, View: 'view', Text: 'text', ActivityIndicator: 'spinner' },
    get './LaboratoryMapRenderer.native'() { throw moduleError; },
    '@/constants/theme': { Colors: {}, Spacing: {} },
  });
  assert.equal(typeof entries.default, 'function');
  assert.equal(typeof entries.LabPreview, 'function');
  assert.equal(typeof entries.LabPickerMap, 'function');
  assert.equal(loaders.length, 3);
  await assert.rejects(loaders[0], moduleError);
  await assert.rejects(loaders[1], moduleError);
  await assert.rejects(loaders[2], moduleError);
  const element = entries.default({}).props.children;
  const boundary = new element.type(element.props);
  boundary.state = element.type.getDerivedStateFromError(moduleError);
  assert.match(boundary.render().props.children, /Peta native gagal dimuat/);
});

test('the map bridge accepts only current, ordered, validated messages within its size limit', () => {
  const { encodeMapMessage, readMapCommand, readMapEvent, mapLabs, mapLocation, mapUpdates } = protocol;
  const labs = mapLabs([lab, { ...lab, id: 'archived', aktif: false }, { ...lab, id: 'bad', radiusMeters: 9 }],
    new Set([lab.id]));
  assert.deepEqual(labs.map(({ id, ongoing }) => [id, ongoing]), [[lab.id, true]]);
  const location = mapLocation({ latitude: 0, longitude: 0, heading: Infinity }, true);
  assert.deepEqual(location, { latitude: 0, longitude: 0, heading: null, assistant: true });
  const state = { labs, location, selection: lab.id };
  const [snapshot] = mapUpdates(undefined, state);
  const encoded = encodeMapMessage(snapshot, '42', 1);
  assert.deepEqual(readMapCommand(encoded, '42', 0)?.data, state);
  assert.equal(readMapCommand(encoded, '43', 0), undefined);
  assert.equal(readMapCommand(encoded, '42', 1), undefined);
  assert.equal(readMapCommand(encoded.replace('"version":1', '"version":2'), '42', 0), undefined);
  assert.equal(readMapCommand('invalid JSON', '42', 0), undefined);
  assert.equal(readMapCommand(encoded.padEnd(600000), '42', 0), undefined);
  assert.equal(encodeMapMessage({ type: 'labSelected', id: 'x'.repeat(600000) }, '42', 1), undefined);
  for (const command of [
    { type: 'navigate', data: '/presensi' },
    { type: 'labs', data: [{ ...labs[0], radiusMeters: 501 }] },
    { type: 'labs', data: [labs[0], labs[0]] },
    { type: 'location', data: { ...location, heading: 361 } },
    { type: 'recenter', data: { latitude: 91, longitude: 0 } },
    { type: 'selection', data: 'invalid/id' },
  ]) {
    assert.equal(readMapCommand(encodeMapMessage(command, '42', 1), '42', 0), undefined);
  }
  assert.equal(readMapEvent(encodeMapMessage({ type: 'labSelected', id: lab.id }, '42', 1), '42', 0).id, lab.id);
  assert.equal(readMapEvent(encodeMapMessage({ type: 'labSelected', id: ' ' }, '42', 1), '42', 0), undefined);
  assert.equal(readMapEvent(encodeMapMessage({ type: 'mapError', code: 'unknown' }, '42', 1), '42', 0), undefined);
  const latest = { ...state, location: { ...location, latitude: 1 } };
  assert.deepEqual(mapUpdates(state, latest), [{ type: 'location', data: latest.location }]);
  assert.deepEqual(mapUpdates(latest, latest), []);
});

test('the local Leaflet document ships its runtime with a matching content-security hash', () => {
  const { default: html } = loadMapsSource('features/maps/leafletHtml.generated');
  const script = html.match(/<script>([\s\S]+)<\/script>/)[1];
  const hash = createHash('sha256').update(script).digest('base64');
  assert.ok(html.includes(`script-src 'sha256-${hash}'`));
  assert.match(html, /Leaflet 1\.9\.4/);
  assert.match(html, /BSD 2-Clause License/);
  assert.match(html, /img-src https:\/\/tile\.openstreetmap\.org data:/);
  assert.doesNotMatch(html, /<script[^>]*\bsrc=|<link[^>]*\bhref=/i);
  assert.doesNotThrow(() => new (require('node:vm').Script)(script));
});

test('the document side handles the two message targets, deduplicates commands and cleans up', () => {
  const sent = [];
  const applied = [];
  let disposed = 0;
  const browser = new EventTarget();
  const document = new EventTarget();
  browser.ReactNativeWebView = { postMessage: (packet) => sent.push(JSON.parse(packet)) };
  const { startNativeMap } = loadMapsSource('features/maps/nativeMapDocument', {
    './leafletMap': { createLeafletMap: () => ({
      apply: (message) => applied.push(message),
      dispose: () => disposed++,
    }) },
    './mapProtocol': protocol,
  });
  startNativeMap(browser, { ownerDocument: document, dataset: { instance: '42' } });
  assert.equal(sent[0].type, 'ready');
  const recenter = { type: 'recenter', data: { latitude: -7.052, longitude: 110.44 } };
  for (const [target, sequence] of [[document, 1], [browser, 1], [browser, 2]]) {
    target.dispatchEvent(new MessageEvent('message', { data: protocol.encodeMapMessage(recenter, '42', sequence) }));
  }
  assert.deepEqual(applied.map(({ sequence }) => sequence), [1, 2]);
  browser.dispatchEvent(new Event('pagehide'));
  document.dispatchEvent(new MessageEvent('message', { data: protocol.encodeMapMessage(recenter, '42', 3) }));
  assert.equal(applied.length, 2);
  assert.equal(disposed, 1);
});

test('Leaflet reuses lab layers and keeps camera state as radius and GPS change', () => {
  const listeners = new Map();
  const markers = [];
  const circles = [];
  const camera = [];
  const selected = [];
  function element() {
    return { setAttribute() {}, classList: { toggle() {} }, style: {}, append() {} };
  }
  function layer(list) {
    const node = element();
    const record = {
      addTo: () => record,
      setLatLng: (point) => { record.position = point; },
      setRadius: (radius) => { record.radius = radius; },
      setIcon: (icon) => { record.icon = icon; },
      getElement: () => node,
      bindPopup: (label) => { record.popup = label; },
      setPopupContent: (label) => { record.popup = label; },
      closePopup() {},
      on: (_event, click) => { record.click = click; },
      getBounds: () => ({}),
      remove: () => { record.removed = true; },
    };
    list.push(record);
    return record;
  }
  const tileLayer = {
    on: (name, callback) => listeners.set(name, callback),
    off: () => listeners.clear(),
    addTo() {},
  };
  const map = {
    fitBounds: () => camera.push('fit'),
    setView: () => camera.push('initial'),
    flyTo: (point) => camera.push(point),
    invalidateSize() {},
    hasLayer: () => false,
    remove: () => camera.push('dispose'),
  };
  const L = {
    map: () => map, tileLayer: () => tileLayer, marker: () => layer(markers), circle: () => layer(circles),
    latLngBounds: () => ({ extend() {} }), divIcon: ({ html }) => html,
  };
  const container = { clientWidth: 600, clientHeight: 400, ownerDocument: { createElement: element } };
  const { createLeafletMap } = loadMapsSource('features/maps/leafletMap', { './mapProtocol': protocol });
  const tileFailures = [];
  const renderer = createLeafletMap(L, container, {
    preview: false, onSelect: (id) => selected.push(id), onTileStatus: (failed) => tileFailures.push(failed),
  });
  const [firstLab] = protocol.mapLabs([lab], new Set());
  renderer.apply({ type: 'snapshot', data: { labs: [firstLab], location: null, selection: null } });
  renderer.apply({ type: 'labs', data: [{ ...firstLab, latitude: -7, radiusMeters: 70, nama: '<b>Lab</b>' }] });
  assert.equal(markers.length, 1);
  assert.equal(circles.length, 1);
  assert.deepEqual(markers[0].position, [-7, lab.longitude]);
  assert.equal(circles[0].radius, 70);
  assert.equal(markers[0].popup.textContent, '<b>Lab</b> · Gedung A');
  markers[0].click();
  assert.deepEqual(selected, [lab.id]);
  renderer.apply({ type: 'selection', data: lab.id });
  const user = { latitude: -7, longitude: 110, heading: 0, assistant: false };
  renderer.apply({ type: 'location', data: user });
  renderer.apply({ type: 'location', data: { ...user, longitude: 111 } });
  assert.equal(markers.length, 2);
  assert.deepEqual(markers[1].position, [-7, 111]);
  assert.deepEqual(camera, ['initial', 'fit']);
  renderer.apply({ type: 'recenter', data: user });
  assert.deepEqual(camera.at(-1), [-7, 110]);
  renderer.apply({ type: 'labs', data: [] });
  assert.equal(markers[0].removed, true);
  assert.equal(circles[0].removed, true);
  listeners.get('loading')();
  listeners.get('tileerror')();
  listeners.get('load')();
  assert.deepEqual(tileFailures, [true]);
  renderer.dispose();
  renderer.dispose();
  assert.equal(listeners.size, 0);
  assert.deepEqual(camera, ['initial', 'fit', [-7, 110], 'dispose']);
});

test('the Maps web location watcher reports denied or unavailable and ignores callbacks after cleanup', () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const reported = [];
  const cleared = [];
  let runEffect;
  let position;
  let error;
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { isSecureContext: true, navigator: { geolocation: {
      watchPosition: (onPosition, onError, options) => {
        position = onPosition;
        error = onError;
        assert.equal(options.timeout, 15000);
        return 0;
      },
      clearWatch: (id) => cleared.push(id),
    } } },
  });
  try {
    const { useUserLocation } = loadMapsSource('features/maps/useUserLocation', {
      react: {
        useEffect: (effect) => { runEffect = effect; },
        useRef: (current) => ({ current }),
        useState: (initial) => [initial, (state) => reported.push(state)],
      },
      'react-native': { Platform: { OS: 'web' } },
      'expo-location': {},
      '@/services/maps/laboratories': laboratories,
    });
    useUserLocation(false);
    assert.equal(runEffect(), undefined);
    assert.equal(position, undefined);
    useUserLocation(true);
    const cleanup = runEffect();
    error({ code: 1 });
    assert.deepEqual(reported.at(-1), { status: 'denied', canAskAgain: true });
    error({ code: 3 });
    assert.deepEqual(reported.at(-1), { status: 'unavailable' });
    position({ coords: { latitude: 0, longitude: 0 } });
    assert.equal(reported.at(-1).status, 'located');
    cleanup();
    error({ code: 2 });
    assert.equal(reported.at(-1).status, 'located');
    assert.deepEqual(cleared, [0]);
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'window', descriptor);
    else delete globalThis.window;
  }
});

test('the Firestore activity adapter excludes archived, cancelled, and malformed records', () => {
  const listeners = {};
  const { subscribeLabActivity } = loadMapsSource('services/maps/labActivityService', {
    'firebase/firestore': {
      collection: (_db, name) => name,
      onSnapshot: (name, _options, callback) => {
        listeners[name] = callback;
        return () => {};
      },
      Timestamp: class Timestamp {},
    },
    '@/config/firebase': { getFirebaseDb: () => ({}) },
    '@/services/practicumService': { toStatusSesi: () => 'dijadwalkan' },
    './labActivity': labActivity,
  });
  const details = { labId: lab.id, classId: 'kelas-a', startAt: now + hour, endAt: now + 2 * hour };
  function snapshot(rows) {
    return { docs: rows.map(([id, data]) => ({ id, data: () => data })), metadata: { fromCache: false } };
  }
  const unsubscribe = subscribeLabActivity(null, {
    onSessions: ({ items }) => assert.deepEqual(items.map(({ id, labId }) => [id, labId]), [
      ['valid', 'lab-a'], ['missing-lab', ''], ['space-padded-lab', ' lab-a '], ['invalid-path', ''],
    ]),
    onSchedules: ({ items }) => {
      assert.deepEqual(items.map(({ id }) => id), ['valid', 'weekly', 'mixed']);
      assert.equal(items[2].start, details.startAt);
      assert.equal(items[2].end, details.endAt);
      assert.equal('weekday' in items[2], false);
    },
  });
  try {
    listeners.sessions(snapshot([
      ['valid', { ...details, status: 'closed' }],
      ['missing-lab', { ...details, labId: undefined, ruang: 'Lab A', status: 'open' }],
      ['space-padded-lab', { ...details, labId: ' lab-a ', status: 'open' }],
      ['invalid-path', { ...details, labId: 'laboratories/lab-a', status: 'open' }],
      ['cancelled', { ...details, status: 'cancelled' }],
      ['unknown', { ...details, status: 'unknown' }],
      ['archived', { ...details, status: 'closed', archived: true }],
    ]));
    const weekly = { ...details, startAt: '10:00', endAt: '11:00', hari: 'Jumat', jamMulai: '10:00', jamSelesai: '11:00' };
    listeners.schedules(snapshot([
      ['valid', details],
      ['weekly', weekly],
      ['mixed', { ...weekly, startAt: details.startAt, endAt: details.endAt }],
      ['cancelled', { ...details, status: 'cancelled' }],
      ['archived', { ...details, archived: true }],
      ['bad-date', { ...weekly, startAt: '2026-02-30T10:00:00' }],
      ['missing-lab', { ...details, labId: undefined, ruang: 'Lab A' }],
      ['invalid-path', { ...details, labId: 'laboratories/lab-a' }],
    ]));
  } finally {
    unsubscribe();
  }
});

test('Maps uses catalog class names and the verified legacy session for an assigned lab', async () => {
  const listeners = new Map();
  const latest = {};
  const { subscribeLabActivity } = loadMapsSource('services/maps/labActivityService', {
    'firebase/firestore': {
      collection: (_db, name) => name,
      doc: (name, id) => `${name}/${id}`,
      query: (name) => name,
      where: () => null,
      onSnapshot: (name, _options, callback) => { listeners.set(name, callback); return () => listeners.delete(name); },
      Timestamp: class {},
    },
    '@/config/firebase': { getFirebaseDb: () => ({}) },
    '@/services/practicumService': { toStatusSesi: () => 'dijadwalkan' },
    '@/services/scheduleApi': { postSchedule: async () => ({
      classes: [{ id: 'kelas-a', nama: 'PPK A' }], legacySessions: ['ses-legacy'], legacySessionLabs: { 'ses-legacy': 'lab-a' },
    }) },
    './labActivity': labActivity,
  });
  const stop = subscribeLabActivity('lab-a', {
    onSessions: ({ items }) => { latest.sessions = items; },
    onClasses: ({ items }) => { latest.classes = items; },
    onSchedules: () => {}, onError: (error) => { throw error; },
  }, 'labId', 'asprak');
  await new Promise(setImmediate);
  assert.equal(listeners.has('classes/lab-a'), false);
  assert.equal(latest.classes[0].name, 'PPK A');
  const emitLegacy = listeners.get('sessions/ses-legacy');
  assert.equal(typeof emitLegacy, 'function');
  listeners.get('sessions')({ docs: [], metadata: { fromCache: false } });
  emitLegacy({ id: 'ses-legacy', data: () => ({ classId: 'kelas-a', scheduleId: 'jadwal-a', status: 'closed',
    startAt: '2026-11-30T10:00:00', endAt: '2026-11-30T11:00:00' }) });
  assert.equal(latest.sessions[0].scheduleId, 'jadwal-a');
  stop();
  assert.equal(listeners.size, 0);
});

test('membership requires a server-confirmed active document for the current UID', () => {
  let emit;
  let stopped = false;
  const updates = [];
  const { subscribeActiveClassIds } = loadMapsSource('services/maps/labActivityService', {
    'firebase/firestore': {
      collection: (_db, name) => name,
      where: (...args) => args,
      query: (...args) => args,
      onSnapshot: (target, options, callback) => {
        assert.deepEqual(target, ['classMembers', ['uid', '==', 'student']]);
        emit = typeof options === 'function' ? options : callback;
        return () => { stopped = true; };
      },
    },
    '@/config/firebase': { getFirebaseDb: () => ({}) },
    '@/services/practicumService': {},
    './labActivity': labActivity,
  });
  const unsubscribe = subscribeActiveClassIds('student', (ids) => updates.push(ids), assert.fail);
  const rows = [
    ['kelas-a_student', 'kelas-a', 'student', true],
    ['kelas-b_student', 'kelas-b', 'student', false],
    ['kelas-c_other', 'kelas-c', 'other', true],
    ['wrong-id', 'kelas-d', 'student', true],
  ];
  const docs = rows.map(([id, classId, uid, active]) => ({ id, data: () => ({ classId, uid, active }) }));
  emit({ docs, metadata: { fromCache: true, hasPendingWrites: false } });
  emit({ docs, metadata: { fromCache: false, hasPendingWrites: true } });
  emit({ docs, metadata: { fromCache: false, hasPendingWrites: false } });
  emit({
    docs: [
      { id: 'kelas-c_student', data: () => ({ classId: 'kelas-c', uid: 'student', active: true }) },
      { id: 'kelas-a_student', data: () => ({ classId: 'kelas-a', uid: 'student', active: true }) },
    ],
    metadata: { fromCache: false, hasPendingWrites: false },
  });
  emit({ docs: [], metadata: { fromCache: false, hasPendingWrites: false } });
  assert.deepEqual(updates, [undefined, undefined, ['kelas-a'], ['kelas-a', 'kelas-c'], []]);
  unsubscribe();
  assert.equal(stopped, true);
});

test('lab listener ignores optimistic archives and publishes the confirmed active list', () => {
  let emit;
  let stopped = false;
  const updates = [];
  const { subscribeLaboratories } = loadMapsSource('services/maps/laboratoryService', {
    'firebase/firestore': {
      collection: (_db, name) => name,
      onSnapshot: (target, options, callback) => {
        assert.equal(target, 'laboratories');
        assert.equal(options.includeMetadataChanges, true);
        emit = callback;
        return () => { stopped = true; };
      },
    },
    '@/config/firebase': { getFirebaseDb: () => ({}) },
    './laboratories': laboratories,
  });
  const unsubscribe = subscribeLaboratories((snapshot) => updates.push(snapshot), assert.fail);
  const archived = { ...lab, aktif: false };
  const emitLab = (item, hasPendingWrites, fromCache = false) => emit({
    docs: [{ id: item.id, data: () => item }], size: 1, metadata: { fromCache, hasPendingWrites },
  });
  emitLab(lab, false, true);
  emitLab(lab, false);
  emitLab(archived, true);
  assert.equal(updates.length, 2);
  assert.equal(updates[0].fromCache, true);
  assert.deepEqual(activeLaboratories(updates.at(-1).laboratories), [lab]);
  emitLab(archived, false);
  assert.deepEqual(activeLaboratories(updates.at(-1).laboratories), []);
  unsubscribe();
  assert.equal(stopped, true);
});

test('lab CRUD persists the master schema and waits for acknowledgements or errors', async () => {
  const writes = [];
  const pending = [];
  const write = (method) => (ref, payload) => {
    writes.push({ method, ref, payload });
    return new Promise((resolve, reject) => pending.push({ resolve, reject }));
  };
  const { saveLaboratory, archiveLaboratory } = loadMapsSource('services/maps/laboratoryService', {
    'firebase/firestore': {
      collection: (_db, name) => name,
      doc: (ref, ...path) => ({ id: path.at(-1) ?? 'generated-id', collection: typeof ref === 'string' ? ref : path[0] }),
      getDocFromServer: async ({ id }) => ({
        data: () => id === 'missing' ? undefined : { kode: 'A', nama: 'Mata Kuliah A', aktif: id === 'course-a' },
      }),
      serverTimestamp: () => 'server-time',
      writeBatch: () => ({
        set: (ref, payload) => writes.push({ method: 'create', ref, payload }),
        commit: () => new Promise((resolve, reject) => pending.push({ resolve, reject })),
      }),
      updateDoc: write('update'),
    },
    '@/config/firebase': { getFirebaseDb: () => ({}) },
    './laboratories': laboratories,
  });
  const actor = { uid: 'assistant', role: 'aslab', managedCourseIds: ['different-course'] };
  const student = { uid: 'student', role: 'praktikan' };
  async function assertSaveFailed(input, expected, user = actor) {
    const result = await saveLaboratory(user, input);
    assert.equal(result.status, 'FAILED');
    assert.match(result.cause.message, expected);
  }
  await assertSaveFailed(lab, /Hanya aslab/, student);
  await assert.rejects(archiveLaboratory(student, lab.id), /Hanya aslab/);
  await assertSaveFailed({ ...lab, radiusMeters: 5 }, /Radius/);
  await assertSaveFailed(lab, /Pilih mata kuliah aktif/);
  await assertSaveFailed({ ...lab, courseId: 'inactive' }, /nonaktif/);
  await assertSaveFailed({ ...lab, courseId: 'missing' }, /belum tersedia/);
  assert.deepEqual(writes, []);

  let confirmed = false;
  const creating = saveLaboratory(actor, { ...lab, nama: ' Lab A ', courseId: 'course-a' }).then(() => { confirmed = true; });
  await flushAsyncWork();
  assert.equal(confirmed, false);
  assert.deepEqual(writes[0], {
    method: 'create', ref: { collection: 'laboratories', id: 'generated-id' },
    payload: { ...lab, courseId: 'course-a', courseNama: 'Mata Kuliah A', id: 'generated-id', updatedBy: actor.uid,
      updatedAt: 'server-time', createdBy: actor.uid, createdAt: 'server-time' },
  });
  assert.equal(writes.length, 1);
  pending[0].resolve();
  await creating;
  assert.equal(confirmed, true);

  const updated = { ...lab, latitude: -7.06, longitude: 110.45, radiusMeters: 50 };
  const updating = saveLaboratory(actor, updated, lab.id);
  assert.deepEqual(writes[1], {
    method: 'update', ref: { collection: 'laboratories', id: lab.id },
    payload: {
      nama: lab.nama, kode: lab.kode, gedung: lab.gedung, kapasitas: lab.kapasitas,
      latitude: -7.06, longitude: 110.45, radiusMeters: 50, updatedAt: 'server-time', updatedBy: actor.uid,
    },
  });
  pending[1].reject(Object.assign(new Error('offline'), { code: 'unavailable' }));
  const failed = await updating;
  assert.equal(failed.status, 'FAILED');
  assert.equal(failed.cause.code, 'unavailable');

  const archiving = archiveLaboratory(actor, lab.id);
  assert.deepEqual(writes[2], {
    method: 'update', ref: { collection: 'laboratories', id: lab.id },
    payload: { aktif: false, updatedAt: 'server-time', updatedBy: actor.uid },
  });
  pending[2].resolve();
  await archiving;
});

test('the maps screen closes an archived marker selection and preserves the attendance shortcut for the open session', () => {
  const states = [];
  const navigations = [];
  let cursor = 0;
  let currentLabs = [lab];
  const { MapsScreen } = loadMapsSource('features/maps/MapsScreen.tsx', {
    react: {
      useState: (initial) => {
        const index = cursor++;
        if (!(index in states)) states[index] = initial;
        return [states[index], (value) => { states[index] = value; }];
      },
      useMemo: (compute) => compute(),
      useCallback: (callback) => callback,
      useRef: (current) => ({ current }),
    },
    'expo-router': {
      useIsFocused: () => true,
      useSitemap: () => ({ href: '/presensi/[sesiId]', children: [] }),
      router: { push: (href) => navigations.push(href) },
    },
    'react-native': { StyleSheet: { create: (styles) => styles }, Text: 'text', View: 'view' },
    'react-native-safe-area-context': { SafeAreaView: 'safe-area' },
    '@/components/ui/AppButton': { AppButton: 'button' },
    '@/components/ui/InfoBanner': { InfoBanner: 'banner' },
    'expo-location': {},
    '@/constants/theme': loadMapsSource('constants/theme'),
    '@/services/maps/laboratories': laboratories,
    './LabActivitySheet': { LabActivitySheet: 'activity' },
    './LabManagementModal': { LabManagementModal: 'management' },
    './LaboratoryMap': 'map',
    './MapFrame': { MapAttribution: 'attribution' },
    './simulatedLaboratories': { simulatedLaboratories: [] },
    './useMapsData': {
      useLaboratoryData: () => ({ snapshot: { laboratories: currentLabs, documentCount: currentLabs.length, fromCache: false } }),
      useMapsActivity: () => ({
        activities: getLabActivities([session('open-session', 'dibuka', now, now + hour)], [], now),
        classes: new Map(),
      }),
    },
    './useUserLocation': { useUserLocation: () => ({ state: { status: 'located' } }) },
  });
  function render(role = 'praktikan') {
    cursor = 0;
    return jsxElements(MapsScreen({ actor: { uid: 'student', role } }));
  }
  const map = () => render().find(({ type }) => type === 'map');
  const sheet = () => render().find(({ type }) => type === 'activity');

  map().props.onSelect(lab.id);
  assert.equal(sheet().props.lab.id, lab.id);
  assert.equal(render().some(({ type }) => type === 'management'), false);
  sheet().props.onAttendance();
  assert.deepEqual(navigations, ['/presensi/open-session']);
  map().props.onSelect(lab.id);
  currentLabs = [{ ...lab, radiusMeters: 50 }];
  assert.equal(sheet().props.lab.radiusMeters, 50);
  currentLabs = [{ ...lab, aktif: false }];
  assert.equal(sheet(), undefined);
  assert.deepEqual(map().props.laboratories, []);
  currentLabs = [lab];
  assert.equal(sheet(), undefined);
  const aslabMap = render('aslab');
  const manage = aslabMap.find((item) => item.type === 'button' && item.props.label === 'Kelola lab');
  assert.ok(manage);
  assert.equal(aslabMap.some(({ type }) => type === 'management'), false);
  manage.props.onPress();
  assert.equal(navigations.at(-1), '/kelola-lab');
});

test('lab form confirms writes, prevents double-submit, and keeps the draft on failure', async () => {
  const states = [];
  const refs = new Map();
  const pending = [];
  const submitted = [];
  const retries = [];
  const courseA = { id: 'course-a', kode: 'A', nama: 'Mata Kuliah A', aktif: true };
  const courseB = { id: 'course-b', kode: 'B', nama: 'Mata Kuliah B', aktif: true };
  let courses = [courseA];
  let cursor = 0;
  const { LabManagementModal } = loadMapsSource('features/maps/LabManagementModal.tsx', {
    react: {
      useEffect: () => {},
      useState: (initial) => {
        const index = cursor++;
        if (!(index in states)) states[index] = initial;
        return [states[index], (value) => {
          states[index] = typeof value === 'function' ? value(states[index]) : value;
        }];
      },
      useRef: (current) => {
        const index = cursor++;
        if (!refs.has(index)) refs.set(index, { current });
        return refs.get(index);
      },
    },
    'react-native': { StyleSheet: { create: (styles) => styles }, View: 'view', Text: 'text' },
    '@/components/ui/AppButton': { AppButton: 'button' },
    '@/components/ui/FormField': { FormField: 'field' },
    '@/components/ui/InfoBanner': { InfoBanner: 'banner' },
    'expo-location': {},
    '@/constants/theme': { Colors: {}, FontSize: {}, Spacing: {} },
    '@/services/maps/laboratoryService': {
      saveLaboratory: (_actor, input) => {
        submitted.push(input);
        return new Promise((resolve, reject) => pending.push({ resolve, reject }));
      },
      retryLaboratorySynchronization: async (_actor, id) => {
        retries.push(id);
        return { status: 'SAVED', laboratoryId: id, updatedSessions: 1 };
      },
    },
    '@/services/maps/laboratories': laboratories,
    './LaboratoryMap': { LabPreview: 'preview' },
    './MapSheet': { MapSheet: 'sheet' },
  });
  function elements() {
    cursor = 0;
    const tree = LabManagementModal({
      visible: true, actor: { role: 'aslab', managedCourseIds: ['course-a'] },
      laboratories: [{ ...lab, courseId: 'course-a' }], courses, writable: true,
    });
    return jsxElements(tree);
  }
  const button = (label) => elements().find((item) => item.type === 'button' && item.props.label === label);
  button('Edit').props.onPress();
  const submit = button('Simpan laboratorium').props.onPress;
  submit();
  submit();
  assert.equal(pending.length, 1);
  pending[0].resolve({ status: 'FAILED', cause: Object.assign(new Error('denied'), { code: 'permission-denied' }) });
  await flushAsyncWork();
  assert.ok(button('Simpan laboratorium'));
  assert.ok(elements().some((item) => item.type === 'banner' && /menolak/.test(item.props.message)));
  button('Simpan laboratorium').props.onPress();
  pending[1].resolve({
    status: 'SAVED_WITH_SYNC_ERROR', laboratoryId: lab.id, updatedSessions: 8,
    error: { stage: 'sessions-commit', code: 'permission-denied' },
  });
  await flushAsyncWork();
  assert.ok(button('Tambah laboratorium'));
  assert.ok(elements().some((item) => item.type === 'banner' && item.props.tone === 'warning'
    && /Laboratorium tersimpan.*8 sesi.*permission-denied/.test(item.props.message)));
  assert.ok(!elements().some((item) => item.type === 'banner' && item.props.tone === 'success'));
  button('Ulangi sinkronisasi sesi').props.onPress();
  await flushAsyncWork();
  assert.deepEqual(retries, [lab.id]);
  assert.equal(submitted.length, 2);
  assert.equal(button('Ulangi sinkronisasi sesi'), undefined);
  assert.ok(elements().some((item) => item.type === 'banner' && item.props.tone === 'success'));
  courses = [courseA, courseB, { id: 'inactive', kode: 'C', nama: 'Nonaktif', aktif: false }];
  button('Tambah laboratorium').props.onPress();
  assert.equal(button('Simpan laboratorium').props.disabled, true);
  assert.equal(button('C · Nonaktif'), undefined);
  button('B · Mata Kuliah B').props.onPress();
  assert.equal(button('Simpan laboratorium').props.disabled, false);
  button('Simpan laboratorium').props.onPress();
  assert.equal(submitted.at(-1).courseId, 'course-b');
  pending[2].resolve();
  await flushAsyncWork();
});

test('Kelola Lab lists legacy labs in Semua and filters only exact courses', () => {
  const states = [];
  let cursor = 0;
  let loadCatalog;
  const activeLabs = [
    { ...lab, courseId: 'course-a' },
    { ...lab, id: 'lab-b', nama: 'Lab B' },
    { ...lab, id: 'lab-c', nama: 'Lab C', courseId: 'course-b' },
    { ...lab, id: 'archived', nama: 'Arsip', aktif: false },
  ];
  const { default: KelolaLabScreen } = loadMapsSource('app/(tabs)/kelola-lab.tsx', {
    react: {
      useState(initial) {
        const i = cursor++;
        if (!(i in states)) states[i] = initial;
        return [states[i], (next) => { states[i] = next; }];
      },
      useEffect: (effect) => { loadCatalog ??= effect; },
    },
    'react-native': { Platform: { OS: 'web' }, Pressable: 'pressable', StyleSheet: { create: (styles) => styles }, ScrollView: 'scroll', View: 'view', Text: 'text', TouchableOpacity: 'touch' },
    'expo-router': { Redirect: 'redirect' },
    'firebase/firestore': {
      collection: () => ({}),
      onSnapshot: (_ref, _options, onData) => onData({
        metadata: { hasPendingWrites: false, fromCache: false },
        docs: ['a', 'b'].map((id) => ({
          id: 'course-' + id, data: () => ({ kode: id, nama: 'Mata Kuliah ' + id, aktif: true }),
        })),
      }),
    },
    '@/components/ui/AppButton': { AppButton: 'button' },
    '@/components/ui/AppCard': { AppCard: 'card' },
    '@/components/ui/AppIcon': { AppIcon: 'icon' },
    '@/components/ui/FilterChip': { FilterChip: 'chip' },
    '@/components/ui/InfoBanner': { InfoBanner: 'banner' },
    '@/components/ui/ScreenContainer': { ScreenContainer: 'screen' },
    '@/components/ui/SkeletonCard': { SkeletonCard: 'skeleton' },
    '@/constants/theme': { Colors: {}, FontFamily: {}, FontSize: {}, Radius: {}, Spacing: {} },
    '@/config/firebase': { getFirebaseDb: () => ({}) },
    '@/contexts/AuthContext': { useAuth: () => ({ pengguna: { role: 'aslab' } }) },
    '@/features/aslab/BulkInsertModal': { BulkInsertModal: 'bulk' },
    '@/features/aslab/CourseManagementModal': { CourseManagementModal: 'course-modal' },
    '@/features/aslab/ManageAsprakModal': { ManageAsprakModal: 'assignment' },
    '@/features/aslab/MemberTransferModal': { MemberTransferModal: 'transfer' },
    '@/features/maps/LabManagementModal': { LabManagementModal: 'editor' },
    '@/features/maps/useMapsData': { useLaboratoryData: () => ({ snapshot: { laboratories: activeLabs, fromCache: false } }) },
    '@/features/notifications/NotificationBell': { NotificationBell: 'bell' },
    '@/services/maps/laboratories': laboratories,
  });
  const render = () => {
    cursor = 0;
    return jsxElements(KelolaLabScreen());
  };
  const text = () => render().filter((item) => item.type === 'text').map((item) => item.props.children);
  render();
  loadCatalog();
  assert.ok(text().includes('Lab A'));
  assert.ok(text().includes('Lab B'));
  assert.ok(text().includes('Lab C'));
  assert.ok(text().includes('Belum ditetapkan'));
  assert.ok(!text().includes('Arsip'));
  render().find((item) => item.type === 'chip' && item.props.label === 'b · Mata Kuliah b').props.onPress();
  assert.ok(text().includes('Lab C'));
  assert.ok(!text().includes('Lab B'));
  assert.ok(!text().includes('Lab A'));
  render().find((item) => item.type === 'chip' && item.props.label === 'Semua').props.onPress();
  assert.ok(text().includes('Lab B'));
});

test('the picker bridge validates coordinates, radius, sequence and document instance', () => {
  const { encodeMapMessage, readMapCommand, readMapEvent, mapUpdates } = protocol;
  const point = { latitude: -90, longitude: 180 };
  const message = { type: 'locationPicked', point };
  const packet = encodeMapMessage(message, 'picker', 2);
  assert.deepEqual(readMapEvent(packet, 'picker', 1).point, point);
  assert.equal(readMapEvent(packet, 'previous', 1), undefined);
  assert.equal(readMapEvent(packet, 'picker', 2), undefined);
  for (const invalid of [null, {}, { lat: -7, lng: 110 },
    { latitude: NaN, longitude: 0 }, { latitude: 0, longitude: Infinity },
    { latitude: -91, longitude: 0 }, { latitude: 0, longitude: 181 }]) {
    assert.equal(readMapEvent(encodeMapMessage({ ...message, point: invalid }, 'picker', 3), 'picker', 2), undefined);
  }
  const state = { labs: [], location: null, selection: null, picker: { center: null, point: null, radius: 30 } };
  const snapshot = encodeMapMessage(mapUpdates(undefined, state)[0], 'picker', 1);
  assert.deepEqual(readMapCommand(snapshot, 'picker', 0).data, state);
  const picker = { ...state.picker, point, radius: 50 };
  assert.deepEqual(mapUpdates(state, { ...state, picker }), [{ type: 'picker', data: picker }]);
  for (const radius of [8, 501, '30']) {
    const invalid = encodeMapMessage({ type: 'picker', data: { ...picker, radius } }, 'picker', 2);
    assert.equal(readMapCommand(invalid, 'picker', 1), undefined);
  }
});

test('the native document emits locationPicked only for picker maps and keeps labSelected for ordinary maps', () => {
  const { startNativeMap } = loadMapsSource('features/maps/nativeMapDocument', {
    './leafletMap': { createLeafletMap: (_leaflet, container, options) => {
      container.onReady(options);
      return { dispose() {} };
    } },
    './mapProtocol': protocol,
  });
  const point = { latitude: -7, longitude: 110 };
  for (const picker of [false, true]) {
    const browser = new EventTarget();
    const sent = [];
    browser.ReactNativeWebView = { postMessage: (packet) => sent.push(packet) };
    let handlers;
    startNativeMap(browser, {
      ownerDocument: new EventTarget(), dataset: { instance: '42', picker: String(picker) },
      onReady: (options) => { handlers = options; },
    });
    if (picker) handlers.onLocationPicked(point);
    else {
      assert.equal(handlers.onLocationPicked, undefined);
      handlers.onSelect(lab.id);
    }
    assert.equal(protocol.readMapEvent(sent[0], '42', 0).type, 'ready');
    const event = protocol.readMapEvent(sent[1], '42', 1);
    assert.equal(event.type, picker ? 'locationPicked' : 'labSelected');
    assert.deepEqual(picker ? event.point : event.id, picker ? point : lab.id);
    browser.dispatchEvent(new Event('pagehide'));
  }
});

test('the native picker accepts only validated events from its current WebView', () => {
  const state = [];
  const refs = [];
  let stateIndex = 0;
  let refIndex = 0;
  let mount;
  const picked = [];
  const { LabPickerMap } = loadMapsSource('features/maps/LaboratoryMapRenderer.native.tsx', {
    react: {
      useState: (initial) => {
        const index = stateIndex++;
        if (!(index in state)) state[index] = typeof initial === 'function' ? initial() : initial;
        return [state[index], (value) => { state[index] = value; }];
      },
      useRef: (current) => refs[refIndex++] ??= { current },
      useMemo: (compute) => compute(),
      useCallback: (callback) => callback,
      useEffect() {},
      useImperativeHandle() {},
      useLayoutEffect: (setup) => { mount = setup; },
    },
    'react-native': { StyleSheet: { create: (styles) => styles } },
    'react-native-webview': { WebView: 'webview' },
    './leafletHtml.generated': 'data-instance="PPK_MAP_INSTANCE" data-picker="PPK_MAP_PICKER"',
    './MapFrame': { MapFrame: 'frame' },
    './mapProtocol': protocol,
  });
  const map = LabPickerMap({ center: null, point: null, radius: 30, onLocationPicked: (point) => picked.push(point) });
  const document = map.type(map.props);
  function renderDocument() {
    stateIndex = 1;
    refIndex = 0;
    return jsxElements(document.type(document.props)).find(({ type }) => type === 'webview').props;
  }

  let webview = renderDocument();
  const unmount = mount();
  const instance = webview.source.html.match(/data-instance="(\d+)"/)[1];
  assert.match(webview.source.html, /data-picker="true"/);
  const source = webview.source;
  const location = { latitude: -7, longitude: 110 };
  const deliver = (message, sequence, sender = instance) => webview.onMessage({
    nativeEvent: { data: protocol.encodeMapMessage(message, sender, sequence) },
  });
  const event = { type: 'locationPicked', point: location };
  deliver(event, 1);
  assert.deepEqual(picked, []);
  deliver({ type: 'ready' }, 2);
  webview = renderDocument();
  assert.equal(webview.source, source);
  deliver(event, 3, 'previous');
  deliver({ ...event, point: { latitude: 0, longitude: 200 } }, 3);
  deliver({ type: 'labSelected', id: lab.id }, 3);
  assert.deepEqual(picked, []);
  deliver(event, 4);
  deliver(event, 4);
  assert.deepEqual(picked, [location]);
  unmount();
  deliver(event, 5);
  assert.deepEqual(picked, [location]);
});

test('the Web picker can render on the server before Leaflet or the DOM are available', () => {
  const React = require('react');
  const { renderToStaticMarkup } = require('react-dom/server');
  const { LabPickerMap } = loadMapsSource('features/maps/LaboratoryMap.web.tsx', {
    './leafletMap.css': {},
    './leafletVendor.generated.css': {},
    './MapFrame': { MapFrame: ({ children }) => React.createElement('section', null, children) },
    './leafletMap': { createLeafletMap: () => assert.fail('Leaflet must initialize only after mount') },
    './mapProtocol': protocol,
  });
  const markup = renderToStaticMarkup(React.createElement(LabPickerMap, {
    center: null, point: null, radius: 30, onLocationPicked: () => assert.fail('picker event during SSR'),
  }));
  assert.match(markup, /aria-label="Peta pemilihan lokasi"/);
});

test('Leaflet picker moves a single marker and meter circle without changing the camera', () => {
  const clicks = new Map();
  const views = [];
  const markers = [];
  const circles = [];
  const selections = [];
  const pickedPoints = [];
  let disposed = 0;
  let observed;
  let resizeCount = 0;
  let disconnected = false;
  const oldObserver = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class {
    constructor(callback) { this.resize = callback; }
    observe() { observed = this.resize; }
    disconnect() { disconnected = true; }
  };
  const leaf = {
    map: () => ({
      setView: (...args) => views.push(args),
      invalidateSize: () => { resizeCount++; },
      hasLayer: () => false,
      fitBounds: () => assert.fail('picker must preserve the current camera'),
      on: (name, callback) => clicks.set(name, callback),
      off: (name, callback) => { if (clicks.get(name) === callback) clicks.delete(name); },
      remove: () => { disposed++; },
    }),
    tileLayer: () => ({ on() {}, off() {}, addTo() {} }),
    circle: (position, { radius }) => layer(circles, position, radius),
    circleMarker: (position, { radius }) => layer(markers, position, radius),
  };
  function layer(list, position, radius) {
    const state = {
      position, radius,
      addTo: () => state,
      setLatLng: (next) => { state.position = next; return state; },
      setRadius: (next) => { state.radius = next; return state; },
      bringToFront() {},
      remove: () => { state.removed = true; },
    };
    list.push(state);
    return state;
  }
  const { createLeafletMap } = loadMapsSource('features/maps/leafletMap', { './mapProtocol': protocol });
  try {
    const renderer = createLeafletMap(leaf, { clientWidth: 400, clientHeight: 500 }, {
      preview: false,
      onSelect: (id) => selections.push(id),
      onLocationPicked: (point) => pickedPoints.push(point),
      onTileStatus() {},
    });
    const center = { latitude: -7.05, longitude: 110.44 };
    const picker = { center, point: null, radius: 30 };
    renderer.apply({ type: 'snapshot', data: { labs: [], location: null, selection: null, picker } });
    assert.deepEqual(views.map(([point]) => point), [[-7.052, 110.44], [-7.05, 110.44]]);
    const click = clicks.get('click');
    for (const latlng of [{ lat: Infinity, lng: 110 }, { lat: -7, lng: 181 }, { lat: -7.01, lng: 110.41 }]) click({ latlng });
    assert.deepEqual(pickedPoints, [{ latitude: -7.01, longitude: 110.41 }]);
    renderer.apply({ type: 'picker', data: { ...picker, point: pickedPoints[0], radius: null } });
    assert.equal(markers.length, 1);
    assert.equal(circles.length, 0);
    renderer.apply({ type: 'picker', data: { ...picker, point: pickedPoints[0] } });
    click({ latlng: { lat: -7.02, lng: 110.42 } });
    renderer.apply({ type: 'picker', data: { ...picker, point: pickedPoints[1], radius: 70 } });
    observed();
    assert.equal(resizeCount, 1);
    assert.equal(markers.length, 1);
    assert.equal(circles.length, 1);
    assert.deepEqual(markers[0].position, [-7.02, 110.42]);
    assert.deepEqual(circles[0].position, markers[0].position);
    assert.equal(circles[0].radius, 70);
    assert.equal(views.length, 2);
    assert.deepEqual(selections, []);
    renderer.dispose();
    renderer.dispose();
    click({ latlng: { lat: -7, lng: 110 } });
    assert.equal(pickedPoints.length, 2);
    assert.equal(clicks.size, 0);
    assert.equal(disposed, 1);
    assert.equal(disconnected, true);
  } finally {
    if (oldObserver === undefined) delete globalThis.ResizeObserver;
    else globalThis.ResizeObserver = oldObserver;
  }
});

test('confirming the picker changes only the form draft until Save and cancel retains the coordinates', async () => {
  const state = [];
  const writes = [];
  let cursor = 0;
  let location = { latitude: -8, longitude: 111, accuracy: 4 };
  const { LabManagementModal } = loadMapsSource('features/maps/LabManagementModal.tsx', {
    react: {
      useEffect() {},
      useState: (initial) => {
        const slot = cursor++;
        if (!(slot in state)) state[slot] = initial;
        return [state[slot], (value) => { state[slot] = typeof value === 'function' ? value(state[slot]) : value; }];
      },
      useRef: (current) => state[cursor++] ??= { current },
    },
    'react-native': { Keyboard: { dismiss() {} }, StyleSheet: { create: (styles) => styles }, View: 'view', Text: 'text' },
    '@/components/ui/AppButton': { AppButton: 'button' },
    '@/components/ui/FormField': { FormField: 'field' },
    '@/components/ui/InfoBanner': { InfoBanner: 'banner' },
    'expo-location': {},
    '@/constants/theme': { Colors: {}, FontSize: {}, Spacing: {} },
    '@/services/maps/laboratoryService': { saveLaboratory: async (...args) => { writes.push(args); } },
    '@/services/maps/laboratories': laboratories,
    './LaboratoryMap': { LabPreview: 'preview', LabPickerMap: 'picker' },
    './MapSheet': { MapSheet: 'sheet' },
  });
  function elements() {
    cursor = 0;
    return jsxElements(LabManagementModal({
      visible: true, actor: { role: 'aslab' }, laboratories: [{ ...lab, courseId: 'course-a' }],
      courses: [{ id: 'course-a', kode: 'A', nama: 'Mata Kuliah A', aktif: true }], location, writable: true,
    }));
  }
  const button = (label) => elements().find((item) => item.type === 'button' && item.props.label === label).props;
  const item = (type) => elements().find((element) => element.type === type).props;
  const field = (label) => elements().find((element) => element.type === 'field' && element.props.label === label).props;

  button('Tambah laboratorium').onPress();
  button('Pilih Lokasi di Peta').onPress();
  assert.equal(item('sheet').fullScreen, true);
  assert.deepEqual(item('picker').center, { latitude: -8, longitude: 111 });
  assert.equal(button('Gunakan Lokasi Ini').disabled, true);
  button('Batal').onPress();
  assert.equal(field('Latitude').value, '');
  location = undefined;
  button('Pilih Lokasi di Peta').onPress();
  assert.equal(item('picker').center, null);
  item('sheet').onClose();
  button('Kembali ke daftar').onPress();

  button('Edit').onPress();
  button('Pilih Lokasi di Peta').onPress();
  assert.deepEqual(item('picker').center, { latitude: lab.latitude, longitude: lab.longitude });
  assert.equal(item('picker').radius, lab.radiusMeters);
  item('picker').onLocationPicked({ latitude: Infinity, longitude: 110 });
  assert.equal(button('Gunakan Lokasi Ini').disabled, true);
  item('picker').onLocationPicked({ latitude: -7.1, longitude: 110.4 });
  button('Batal').onPress();
  assert.equal(field('Latitude').value, String(lab.latitude));
  assert.equal(field('Longitude').value, String(lab.longitude));
  button('Pilih Lokasi di Peta').onPress();
  item('picker').onLocationPicked({ latitude: -7.12, longitude: 110.42 });
  item('picker').onLocationPicked({ latitude: -7.234567891, longitude: 110.567890123 });
  button('Gunakan Lokasi Ini').onPress();
  assert.equal(field('Latitude').value, '-7.2345679');
  assert.equal(field('Longitude').value, '110.5678901');
  assert.deepEqual(item('preview').point, { latitude: -7.2345679, longitude: 110.5678901 });
  assert.deepEqual(writes, []);
  button('Simpan laboratorium').onPress();
  await flushAsyncWork();
  assert.equal(writes.length, 1);
  assert.equal(writes[0][1].latitude, -7.2345679);
  assert.equal(writes[0][1].longitude, 110.5678901);
  assert.equal(writes[0][2], lab.id);
});

test('course slug builder and validation reject blank or invalid course inputs', () => {
  assert.equal(laboratories.buildCourseId('Praktikum Sistem Informasi', 'IF2106'), 'praktikum-sistem-informasi');
  assert.equal(laboratories.buildCourseId('Jaringan Komputer', 'IF2107'), 'praktikum-jaringan-komputer');
  assert.equal(laboratories.buildCourseId('Praktikum PPK', 'IF2104'), 'praktikum-ppk');
  assert.equal(laboratories.validateCourseInput({ kode: '', nama: 'Sistem Informasi' }), 'Isi kode dan nama mata kuliah.');
  assert.equal(laboratories.validateCourseInput({ kode: 'IF2106', nama: '   ' }), 'Isi kode dan nama mata kuliah.');
  assert.equal(laboratories.validateCourseInput({ kode: 'IF2106', nama: 'Sistem Informasi', defaultGracePeriodMinutes: 200 }),
    'Batas toleransi keterlambatan harus antara 0 dan 120 menit.');
  assert.equal(laboratories.validateCourseInput({ kode: 'IF2106', nama: 'Sistem Informasi', defaultLateFineAmount: -1 }),
    'Nominal denda tidak boleh bernilai negatif.');
  assert.equal(laboratories.validateCourseInput({ kode: 'IF2106', nama: 'Praktikum Sistem Informasi' }), null);
});

test('saveCourseToFirestore enforces aslab role, unique kode, and supports create/update', async () => {
  const store = new Map([
    ['praktikum-ppk', { id: 'praktikum-ppk', kode: 'IF2104', nama: 'Praktikum Pemrograman Komputer', aktif: true }],
  ]);
  const dbToken = { kind: 'db' };
  const docRef = (col, id) => ({ col, id });
  const service = loadMapsSource('services/maps/laboratoryService', {
    '@/config/firebase': { getFirebaseDb: () => dbToken },
    './laboratories': laboratories,
    'firebase/firestore': {
      collection: (_db, name) => ({ col: name }),
      doc: (parent, id) => docRef(parent.col, id),
      getDocFromServer: async () => ({ exists: () => false, data: () => undefined }),
      getDocsFromServer: async () => ({
        docs: [...store.entries()].map(([id, data]) => ({ id, data: () => data })),
      }),
      onSnapshot: () => () => {},
      query: () => ({}),
      runTransaction: async (_db, run) => run({
        get: async (ref) => ({ exists: () => store.has(ref.id) }),
        set: (ref, payload) => { store.set(ref.id, payload); },
      }),
      serverTimestamp: () => 'SERVER_TS',
      updateDoc: async (ref, patch) => {
        store.set(ref.id, { ...(store.get(ref.id) ?? {}), ...patch });
      },
      where: () => ({}),
      writeBatch: () => ({ set: () => {}, update: () => {}, commit: async () => {} }),
    },
  });

  await assert.rejects(
    () => service.saveCourseToFirestore({ uid: 'asprak-1', role: 'asprak' }, { kode: 'IF2107', nama: 'Praktikum Jaringan' }),
    /Hanya aslab/,
  );

  const aslab = { uid: 'aslab-1', role: 'aslab' };
  await assert.rejects(
    () => service.saveCourseToFirestore(aslab, { kode: 'if2104', nama: 'Duplikat PPK' }),
    /sudah terdaftar/,
  );

  const created = await service.saveCourseToFirestore(aslab, {
    kode: 'IF2106',
    nama: 'Praktikum Sistem Informasi',
  });
  assert.deepEqual(created, {
    id: 'praktikum-sistem-informasi',
    kode: 'IF2106',
    nama: 'Praktikum Sistem Informasi',
    aktif: true,
  });
  assert.equal(store.get('praktikum-sistem-informasi')?.defaultGracePeriodMinutes, 15);
  assert.equal(store.get('praktikum-sistem-informasi')?.defaultLateFineAmount, 10000);

  const updated = await service.saveCourseToFirestore(aslab, {
    id: 'praktikum-sistem-informasi',
    kode: 'SI2106',
    nama: 'Praktikum Sistem Informasi Lanjut',
    aktif: false,
  });
  assert.deepEqual(updated, {
    id: 'praktikum-sistem-informasi',
    kode: 'SI2106',
    nama: 'Praktikum Sistem Informasi Lanjut',
    aktif: false,
  });
  assert.equal(store.get('praktikum-sistem-informasi')?.aktif, false);
});
