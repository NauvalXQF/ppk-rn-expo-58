const assert = require('node:assert/strict');
const fs = require('node:fs');
const { test } = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const source = ts.transpileModule(fs.readFileSync('src/services/scheduleApi.ts', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const input = { action: 'save', classId: 'class-a', labId: 'lab-a', hari: 'Rabu',
  jamMulai: '10:00', jamSelesai: '12:00', topik: 'Praktikum' };
const schedule = { id: 'saved', kelasId: 'class-a', praktikumId: 'course', asistenId: 'staff',
  labId: 'lab-a', hari: 'Rabu', jamMulai: '10:00', jamSelesai: '12:00', topik: 'Praktikum', ruang: 'Lab A' };

function setup(fetch, setTimeout = global.setTimeout) {
  const exports = {};
  vm.runInNewContext(source, {
    exports, fetch, setTimeout, clearTimeout, AbortController, SyntaxError,
    process: { env: { EXPO_PUBLIC_API_BASE_URL: 'https://backend.example.test' } },
    require(id) {
      if (id === '@/services/payments/paymentData') return { resolvePaymentApiOrigin: (base) => base };
      if (id === '@/config/firebase') return { getFirebaseAuth: () => ({
        currentUser: { uid: 'staff', getIdToken: async () => 'mock-token' },
      }) };
      throw new Error('Unexpected import ' + id);
    },
  });
  return exports.postSchedule;
}

test('schedule client rejects network errors and times out without a retry or success result', async () => {
  let requests = 0;
  let successes = 0;
  const unreachable = setup(async () => { requests++; throw new TypeError('fetch failed'); });
  await assert.rejects(unreachable('staff', input).then(() => successes++), /tidak dapat dihubungi/);
  const timeout = setup((_url, { signal }) => {
    requests++;
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))));
  }, (callback, ms) => {
    assert.equal(ms, 15_000);
    return setTimeout(callback, 0);
  });
  await assert.rejects(timeout('staff', input).then(() => successes++), /memeriksa hasil sebelum mencoba lagi/);
  assert.equal(requests, 2);
  assert.equal(successes, 0);
});

test('schedule client preserves conflict and disabled feedback and checks result shape per action', async () => {
  const client = (status, payload) => setup(async () => ({ ok: status === 200, status, json: async () => payload }));
  await assert.rejects(client(409, { error: { message: 'Jadwal bentrok.' } })('staff', input), /Jadwal bentrok/);
  await assert.rejects(client(503, null)('staff', input), /belum tersedia/);
  await assert.rejects(client(200, { id: 'saved' })('staff', input), /tidak dapat diverifikasi/);
  await assert.rejects(client(200, { ...schedule, kelasId: 'other' })('staff', input), /tidak dapat diverifikasi/);
  await assert.rejects(client(200, { ...schedule, jamMulai: null })('staff', input), /tidak dapat diverifikasi/);
  assert.equal(await client(200, schedule)('staff', input), schedule);
  const archive = { action: 'archive', id: 'saved' };
  await assert.rejects(client(200, { id: 'wrong' })('staff', archive), /tidak dapat diverifikasi/);
  assert.equal((await client(200, { id: 'saved' })('staff', archive)).id, 'saved');
});

test('A-04 distinguishes catalogue connectivity, authorization and upstream response errors', async () => {
  const action = { action: 'classes' };
  const response = (status) => setup(async () => ({
    ok: status === 200, status, json: async () => { throw new SyntaxError('HTML upstream response'); },
  }));
  await assert.rejects(response(404)('staff', action), /Endpoint katalog kelas tidak ditemukan/);
  await assert.rejects(response(403)('staff', action), /Akses katalog kelas ditolak/);
  await assert.rejects(response(200)('staff', action), /Respons katalog kelas tidak valid/);
  await assert.rejects(setup(async () => { throw new TypeError('fetch failed'); })('staff', action), /katalog kelas tidak dapat dihubungi/);
  const payload = {
    classes: [], members: [], legacySchedules: [], legacySessions: [], legacyScheduleLabs: {},
    legacySessionLabs: {}, labIds: [], schedulingLabIds: [], sessionScopes: [],
  };
  const allowed = setup(async (url, { headers }) => {
    assert.match(url, /\/api\/practicum\/schedules$/);
    assert.equal(headers.Authorization, 'Bearer mock-token');
    assert.equal(headers['Content-Type'], 'application/json');
    return { ok: true, status: 200, json: async () => payload };
  });
  assert.deepEqual((await allowed('staff', action)).members, []);
});
