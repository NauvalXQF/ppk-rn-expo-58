const { createHash } = require('node:crypto');
const { createRequire } = require('node:module');
const { resolve } = require('node:path');
const { planMembershipCoordination, validId } = require('./plan-membership-coordination.cjs');

const rolloutPath = 'membershipCoordinationConfig/rollout';
const maxWrites = 450;
const pointerPath = /^membershipCoordination\/[^/]+\/courses\/[^/]+$/;

function assertAuthorization({ project, apply, confirmProject, expectSnapshot, writersFrozen }) {
  if (!project || !/^(ppk-reactnative|demo-[a-z0-9-]+)$/.test(project)) {
    throw new Error('Specify --project ppk-reactnative or an isolated demo project.');
  }
  if (apply && (confirmProject !== project || !/^[a-f0-9]{64}$/.test(expectSnapshot ?? '') || !writersFrozen)) {
    throw new Error('Apply requires matching --confirm-project, --expect-snapshot, and --writers-frozen.');
  }
}

function parseArgs(args) {
  const options = { apply: false, writersFrozen: false };
  const values = { '--project': 'project', '--confirm-project': 'confirmProject', '--expect-snapshot': 'expectSnapshot' };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--apply') options.apply = true;
    else if (arg === '--writers-frozen') options.writersFrozen = true;
    else if (Object.hasOwn(values, arg) && args[i + 1] && !args[i + 1].startsWith('--')) {
      const key = values[arg];
      if (options[key] !== undefined) throw new Error('Repeated argument.');
      options[key] = args[++i];
    } else throw new Error('Unknown or incomplete argument.');
  }
  assertAuthorization(options);
  return options;
}

function sortedJson(value) {
  return JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
    : item);
}

function planBackfill(project, snapshot) {
  const { classes, courses, members, profiles, coordinates, marker } = snapshot;
  const { writes, blockers } = planMembershipCoordination(snapshot);
  if (marker !== null && marker.ready !== false) {
    blockers.push({ reason: marker.ready === true ? 'rollout-marker-active' : 'invalid-rollout-marker' });
  }
  for (const [memberId, member] of Object.entries(members)) {
    const { uid, classId } = member;
    if (member.active !== true || !validId(uid) || !validId(classId)) continue;
    const profile = profiles.get(uid);
    const classroom = Object.hasOwn(classes, classId) ? classes[classId] : undefined;
    const courseId = classroom?.praktikumId;
    const course = Object.hasOwn(courses, courseId) ? courses[courseId] : undefined;
    if (memberId !== `${classId}_${uid}`) blockers.push({ reason: 'noncanonical-membership', memberId });
    if (profile?.uid !== uid || profile.role !== 'praktikan') blockers.push({ reason: 'invalid-praktikan-profile', memberId });
    if (!classroom || classroom.archived === true || classroom.aktif === false || course?.aktif !== true) {
      blockers.push({ reason: 'inactive-or-missing-class-or-course', memberId });
    }
  }
  if (writes.length > maxWrites) blockers.push({ reason: 'atomic-write-limit', limit: maxWrites });
  const snapshotHash = createHash('sha256').update(sortedJson({
    project, classes, courses, members, profiles: Object.fromEntries(profiles), coordinates, marker,
  })).digest('hex');
  return { project, snapshotHash, activeMembers: Object.keys(members).length, existingPointers: Object.keys(coordinates).length,
    writes: blockers.length ? [] : writes, blockers };
}

async function readSnapshot(db, tx) {
  const [marker, members, classes, courses, pointers] = await Promise.all([
    tx.get(db.doc(rolloutPath)),
    tx.get(db.collection('classMembers').where('active', '==', true).select('uid', 'classId', 'active')),
    tx.get(db.collection('classes').select('praktikumId', 'aktif', 'archived')),
    tx.get(db.collection('courses').select('aktif')),
    tx.get(db.collectionGroup('courses').select('memberId', 'classId')),
  ]);
  const active = Object.fromEntries(members.docs.map((doc) => [doc.id, doc.data()]));
  const uids = new Set(Object.values(active).map(({ uid }) => uid).filter(validId));
  const refs = [...uids].map((uid) => db.doc('users/' + uid));
  const users = refs.length ? await tx.getAll(...refs, { fieldMask: ['uid', 'role'] }) : [];
  const rows = (query) => Object.fromEntries(query.docs.map((doc) => [doc.id, doc.data()]));
  return {
    marker: marker.exists ? { ready: marker.get('ready') ?? null } : null,
    members: active,
    classes: rows(classes),
    courses: rows(courses),
    profiles: new Map(users.map((doc) => [doc.id, doc.data() ?? null])),
    coordinates: Object.fromEntries(pointers.docs
      .filter((doc) => pointerPath.test(doc.ref.path)).map((doc) => [doc.ref.path, doc.data()])),
  };
}

async function runBackfill(db, options) {
  assertAuthorization(options);
  const run = async (tx) => {
    const report = planBackfill(options.project, await readSnapshot(db, tx));
    if (!options.apply) return { ...report, outcome: report.blockers.length ? 'blocked' : 'dry-run' };
    if (report.blockers.length) return { ...report, outcome: 'blocked' };
    if (report.snapshotHash !== options.expectSnapshot) {
      return { ...report, outcome: 'blocked', blockers: [{ reason: 'stale-snapshot' }] };
    }
    for (const write of report.writes) tx.create(db.doc(write.path), write.data);
    return { ...report, outcome: report.writes.length ? 'applied' : 'no-op' };
  };
  return options.apply ? db.runTransaction(run) : db.runTransaction(run, { readOnly: true });
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const host = process.env.FIRESTORE_EMULATOR_HOST;
  const demo = options.project.startsWith('demo-');
  if (demo !== Boolean(host) || (host && (!/^127\.0\.0\.1:[1-9]\d{0,4}$/.test(host)
    || Number(host.split(':')[1]) > 65535))) throw new Error('Use a loopback emulator only with a demo project.');
  const backendRequire = createRequire(resolve(__dirname, '../backend/package.json'));
  const { initializeApp, applicationDefault, deleteApp } = backendRequire('firebase-admin/app');
  const { getFirestore } = backendRequire('firebase-admin/firestore');
  const app = initializeApp({ projectId: options.project, ...(demo ? {} : { credential: applicationDefault() }) });
  try {
    const report = await runBackfill(getFirestore(app), options);
    console.log(JSON.stringify(report, null, 2));
    if (report.outcome === 'blocked') process.exitCode = 2;
  } finally {
    await deleteApp(app);
  }
}

if (require.main === module) {
  main().catch((error) => {
    // SDK errors can embed sensitive configuration. Keep diagnostics free of SDK error bodies.
    console.error('Backfill stopped. Verify arguments or transaction access. Error code:', error.code ?? 'VALIDATION_OR_RUNTIME');
    process.exitCode = 1;
  });
}

module.exports = { parseArgs, runBackfill };
