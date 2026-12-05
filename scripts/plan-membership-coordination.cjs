const { readFileSync } = require('node:fs');

const validId = (id) => typeof id === 'string' && id.trim() === id && id.length > 0
  && id.length <= 512 && !id.includes('/') && !['.', '..'].includes(id) && !/^__.*__$/.test(id);

// Input is an offline snapshot, keyed by document ID for classes/members and by full path for coordinates.
function planMembershipCoordination({ classes, members, coordinates = {} }) {
  const groups = new Map();
  const blockers = [];
  for (const [memberId, member] of Object.entries(members)) {
    if (member.active !== true) continue;
    const { uid, classId } = member;
    const courseId = classes[classId]?.praktikumId;
    if (![uid, classId, courseId, memberId].every(validId)) {
      blockers.push({ reason: 'unresolved-membership', memberId });
      continue;
    }
    const path = `membershipCoordination/${uid}/courses/${courseId}`;
    const rows = groups.get(path) ?? [];
    rows.push({ memberId, classId });
    groups.set(path, rows);
  }
  const writes = [];
  for (const [path, rows] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
    if (rows.length !== 1) {
      blockers.push({ reason: 'multiple-active-memberships', path, memberIds: rows.map(({ memberId }) => memberId).sort() });
      continue;
    }
    const before = coordinates[path];
    const [after] = rows;
    if (!before) writes.push({ path, data: after });
    else if (before.memberId !== after.memberId || before.classId !== after.classId) {
      blockers.push({ reason: 'coordinate-mismatch', path });
    }
  }
  for (const path of Object.keys(coordinates).sort()) {
    if (!groups.has(path)) blockers.push({ reason: 'orphan-coordinate', path });
  }
  return { writes, blockers, readyForCutover: blockers.length === 0 && writes.length === 0 };
}

if (require.main === module) {
  if (process.argv.length !== 3) throw new Error('Usage: node scripts/plan-membership-coordination.cjs <offline-snapshot.json>');
  const plan = planMembershipCoordination(JSON.parse(readFileSync(process.argv[2], 'utf8')));
  console.log(JSON.stringify(plan, null, 2));
  if (plan.blockers.length) process.exitCode = 2;
}
module.exports = { planMembershipCoordination, validId };
