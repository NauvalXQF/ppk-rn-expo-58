import { collection, doc, getDocsFromServer, query, where, type Firestore, type Transaction } from 'firebase/firestore';

export function buildClassMemberId(classId: string, uid: string): string {
  return `${classId.trim()}_${uid.trim()}`;
}

export function findSameCourseClassConflict(
  members: readonly { id: string; kelasId: string }[],
  classes: readonly { id: string; nama: string; praktikumId: string }[],
  uid: string,
  targetClassId: string,
): { fromClassId: string; fromClassName: string; toClassId: string; toClassName: string } | null {
  const cleanUid = uid.trim();
  const cleanTargetId = targetClassId.trim();
  if (!cleanUid || !cleanTargetId) return null;
  const targetClass = classes.find((k) => k.id === cleanTargetId);
  if (!targetClass?.praktikumId) return null;
  const conflict = members.find((m) => {
    if (m.id !== cleanUid || m.kelasId === cleanTargetId) return false;
    return classes.find((k) => k.id === m.kelasId)?.praktikumId === targetClass.praktikumId;
  });
  if (!conflict) return null;
  const fromClassName = classes.find((k) => k.id === conflict.kelasId)?.nama ?? conflict.kelasId;
  return {
    fromClassId: conflict.kelasId,
    fromClassName,
    toClassId: cleanTargetId,
    toClassName: targetClass.nama || cleanTargetId,
  };
}

export async function prepareMembershipCoordination(
  db: Firestore, tx: Transaction, uid: string, courseId: string,
  current?: { memberId: string; classId: string }, next?: { memberId: string; classId: string },
) {
  const ref = doc(db, 'membershipCoordination', uid, 'courses', courseId);
  const existing = (await tx.get(ref)).data();
  const matches = (member: { memberId: string; classId: string }) =>
    existing?.memberId === member.memberId && existing.classId === member.classId;
  if (current && !matches(current)) {
    throw new Error('Koordinasi keanggotaan belum tersedia atau tidak cocok. Hubungi pengelola.');
  }
  if (!current && existing && (!next || !matches(next))) {
    throw new Error('Praktikan sudah terdaftar di kelas lain pada mata kuliah ini.');
  }
  return () => {
    if (next && !matches(next)) tx.set(ref, next);
    if (!next && existing) tx.delete(ref);
  };
}

export function listActiveMemberships(db: Firestore, uid: string) {
  return getDocsFromServer(query(collection(db, 'classMembers'), where('uid', '==', uid), where('active', '==', true)));
}

export async function assertNoParallelMembership(
  db: Firestore, tx: Transaction, candidates: Awaited<ReturnType<typeof listActiveMemberships>>,
  uid: string, courseId: string, targetId: string, sourceDocumentId?: string,
) {
  // Re-read known competing memberships inside the transaction. An unseen insert
  // needs a shared transactional key or a server-side transactional query.
  const other = candidates.docs.filter((item) => item.id !== targetId && item.id !== sourceDocumentId);
  const memberships = await Promise.all(other.map((item) => tx.get(item.ref)));
  const classIds = new Set<string>();
  for (const item of memberships) {
    const data = item.data();
    if (data?.active !== true || data.uid !== uid) continue;
    if (typeof data.classId !== 'string' || !data.classId || data.classId.includes('/')) {
      throw new Error('Kelas keanggotaan aktif tidak dapat diverifikasi.');
    }
    classIds.add(data.classId);
  }
  const classes = await Promise.all([...classIds].map((id) => tx.get(doc(db, 'classes', id))));
  for (const item of classes) {
    const course = item.data()?.praktikumId;
    if (typeof course !== 'string' || !course.trim()) throw new Error('Mata kuliah keanggotaan aktif tidak dapat diverifikasi.');
    if (course === courseId) {
      throw new Error('Praktikan sudah terdaftar di kelas lain pada mata kuliah praktikum ini. Hanya boleh mengambil 1 kelas paralel per praktikum.');
    }
  }
}
