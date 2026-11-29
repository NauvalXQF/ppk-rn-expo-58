import { applicationDefault, deleteApp, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { auditScheduleRecords } from '../src/schedules.ts';

const [flag, projectId, ...rest] = process.argv.slice(2);
const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST;
if (flag !== '--project' || !projectId || !/^[a-z][a-z0-9-]{4,29}$/.test(projectId) || rest.length
  || (emulatorHost && (!projectId.startsWith('demo-') || !/^127\.0\.0\.1:\d{1,5}$/.test(emulatorHost)))
  || (!emulatorHost && projectId.startsWith('demo-'))) {
  console.error('Penggunaan: node --experimental-strip-types scripts/audit-schedules.mjs --project <project-id>');
  process.exit(2);
}

const app = initializeApp(emulatorHost ? { projectId } : { projectId, credential: applicationDefault() });
try {
  const db = getFirestore(app);
  const report = await db.runTransaction(async (tx) => {
    const records = await Promise.all(['schedules', 'classes', 'laboratories'].map(async (name) =>
      new Map((await tx.get(db.collection(name))).docs.map((doc) => [doc.id, doc.data()]))));
    return auditScheduleRecords(...records);
  }, { readOnly: true });
  console.log(JSON.stringify(report, null, 2));
  if (report.unresolved.length || report.conflicts.length) process.exitCode = 1;
} catch {
  console.error('Audit jadwal gagal. Periksa project, credential, dan akses baca.');
  process.exitCode = 2;
} finally {
  await deleteApp(app);
}
