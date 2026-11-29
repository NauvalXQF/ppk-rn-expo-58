import { parseArgs } from 'node:util';
import { applicationDefault, deleteApp, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';

const catalog = [
  { id: 'praktikum-ppk', kode: 'IF2104', nama: 'Praktikum Pemrograman Komputer' },
  { id: 'praktikum-bd', kode: 'IF2105', nama: 'Praktikum Basis Data' },
];

const { values } = parseArgs({
  options: { project: { type: 'string' }, apply: { type: 'boolean', default: false } },
});
const projectId = values.project;
if (!projectId || !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(projectId)) {
  throw new Error('Berikan project ID eksplisit melalui --project=<project-id>.');
}

const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST;
if (emulatorHost && (!/^(127\.0\.0\.1|localhost):[0-9]+$/.test(emulatorHost) || !projectId.startsWith('demo-'))) {
  throw new Error('Gunakan host emulator loopback dan project ID demo-*.');
}
if (!emulatorHost && projectId.startsWith('demo-')) {
  throw new Error('Atur FIRESTORE_EMULATOR_HOST untuk proyek demo.');
}

const app = initializeApp(emulatorHost ? { projectId } : { projectId, credential: applicationDefault() });
try {
  const db = getFirestore(app);
  const refs = catalog.map(({ id }) => db.collection('courses').doc(id));
  const statuses = values.apply
    ? await db.runTransaction(async (tx) => {
      const existing = await tx.getAll(...refs);
      return existing.map((snapshot, index) => {
        if (snapshot.exists) return 'tetap';
        tx.create(refs[index], {
          ...catalog[index],
          aktif: true,
          aslabUids: [],
          defaultGracePeriodMinutes: 15,
          defaultLateFineAmount: 10000,
        });
        return 'dibuat';
      });
    })
    : (await db.getAll(...refs)).map((snapshot) => snapshot.exists ? 'tetap' : 'akan dibuat');
  console.log(`${values.apply ? 'Apply' : 'Dry-run'} · ${projectId}`);
  catalog.forEach(({ id }, index) => console.log(`${id} · ${statuses[index]}`));
} finally {
  await deleteApp(app);
}
