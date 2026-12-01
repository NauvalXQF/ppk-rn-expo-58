import {
  arrayRemove,
  arrayUnion,
  collection,
  doc,
  getDoc,
  getDocs,
  getDocsFromServer,
  query,
  runTransaction,
  serverTimestamp,
  where,
  writeBatch,
  type Transaction,
  type DocumentData,
  type DocumentSnapshot,
} from 'firebase/firestore';
import { getFirebaseAuth, getFirebaseDb } from '@/config/firebase';
import { kirimResetPassword, type ProfilPengguna } from '@/services/authService';
import { getNgrokBypassHeaders, resolvePaymentApiOrigin } from '@/services/payments/paymentData';
import type { AsprakRowData, BulkRowItem, LabRowData, PraktikanRowData } from './bulkCsvService';

export interface ClassAssignment {
  id: string;
  classId: string;
  courseId?: string;
  uid: string;
  nama: string;
  nip: string;
  email: string;
  active: boolean;
  assignedBy?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

/** @deprecated Gunakan `ClassAssignment`. */
export type LabAssignment = ClassAssignment;

export interface ClassMember {
  id?: string;
  classId: string;
  uid: string;
  nama: string;
  nim: string;
  email?: string;
  active: boolean;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export function matchesPraktikanImportTarget(
  preview: { courseId: string; labId?: string; classId: string } | undefined,
  courseId: string,
  labId: string | undefined,
  classId: string | undefined,
): boolean {
  return Boolean(preview && preview.courseId === courseId && preview.labId === labId && preview.classId === classId);
}

export interface ProvisionUserInput {
  rowId: string;
  role: 'praktikan' | 'asprak';
  email: string;
  nama: string;
  nim?: string;
  nip?: string;
}

export interface ProvisionUserResult {
  rowId: string;
  outcome: 'created' | 'existing' | 'conflict' | 'error';
  uid?: string;
  code?: string;
  activationEmailFailed?: boolean;
}

type ProvisionUsersInput = {
  courseId: string;
  labId?: string;
  classId?: string;
  users: ProvisionUserInput[];
};
export type ProvisionUsersFn = (input: ProvisionUsersInput) => Promise<ProvisionUserResult[]>;

const MAX_PROVISION_BATCH_ROWS = 100;
const MAX_PROVISION_BODY_BYTES = 14_000;

function utf8Length(text: string): number {
  let bytes = 0;
  for (const character of text) {
    const code = character.codePointAt(0)!;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return bytes;
}

function chunkProvisionUsers(
  users: ProvisionUserInput[],
  scope: Omit<ProvisionUsersInput, 'users'>,
): ProvisionUserInput[][] {
  const chunks: ProvisionUserInput[][] = [];
  let current: ProvisionUserInput[] = [];

  for (const user of users) {
    const candidate = [...current, user];
    const byteLength = utf8Length(JSON.stringify({ ...scope, users: candidate }));
    if (
      current.length > 0 &&
      (candidate.length > MAX_PROVISION_BATCH_ROWS || byteLength >= MAX_PROVISION_BODY_BYTES)
    ) {
      chunks.push(current);
      current = [user];
    } else {
      current = candidate;
    }
  }
  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}

export async function provisionBulkUsersViaBackend(input: ProvisionUsersInput): Promise<ProvisionUserResult[]> {
  if (!input.courseId.trim() || (!input.labId?.trim() && !input.classId?.trim())) {
    throw new Error('Mata kuliah dan kelas atau laboratorium tujuan wajib dipilih.');
  }
  const user = getFirebaseAuth().currentUser;
  if (!user) {
    throw new Error('Sesi login tidak aktif. Silakan masuk kembali.');
  }
  const base = process.env.EXPO_PUBLIC_API_BASE_URL?.trim() ||
    process.env.EXPO_PUBLIC_PAYMENT_API_URL?.trim();
  if (!base) {
    throw new Error('Alamat backend belum diatur (EXPO_PUBLIC_API_BASE_URL).');
  }
  const origin = resolvePaymentApiOrigin(base, typeof __DEV__ !== 'undefined' ? __DEV__ : true);
  if (!origin) {
    throw new Error('Gunakan HTTPS atau alamat loopback pada development build.');
  }
  const idToken = await user.getIdToken();
  const allResults: ProvisionUserResult[] = [];
  const seen = new Set<string>();
  const unique = input.users.filter((row) => {
    const email = row.email.trim().toLowerCase();
    const identity = (row.role === 'praktikan' ? row.nim : row.nip)?.trim();
    const identityKey = `${row.role}:${identity}`;
    if (seen.has(email) || (identity && seen.has(identityKey))) {
      allResults.push({ rowId: row.rowId, outcome: 'conflict', code: 'DUPLICATE_ROW' });
      return false;
    }
    seen.add(email);
    if (identity) seen.add(identityKey);
    return true;
  });
  const scope = {
    courseId: input.courseId,
    ...(input.labId?.trim() ? { labId: input.labId.trim() } : {}),
    ...(input.classId?.trim() ? { classId: input.classId.trim() } : {}),
  };
  const chunks = chunkProvisionUsers(unique, scope);
  let completedChunks = 0;

  for (const [index, chunk] of chunks.entries()) {
    const body = JSON.stringify({ ...scope, users: chunk });
    if (utf8Length(body) >= MAX_PROVISION_BODY_BYTES) {
      allResults.push(...chunk.map(({ rowId }) => ({ rowId, outcome: 'error' as const, code: 'INVALID_ROW' })));
      continue;
    }
    try {
      const response = await fetch(`${origin}/api/admin/provisioning/users`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
          ...(getNgrokBypassHeaders?.(origin) ?? {}),
        },
        body,
      });
      const payload = (await response.json().catch(() => ({}))) as {
        results?: ProvisionUserResult[];
        error?: { message?: string };
        message?: string;
      };
      if (!response.ok || !Array.isArray(payload.results)) {
        throw new Error(payload.error?.message || payload.message || 'Gagal memproses provisioning akun di backend.');
      }
      allResults.push(...payload.results);
      completedChunks++;
    } catch (error) {
      if (!completedChunks) throw error;
      allResults.push(...chunks.slice(index).flat().map(({ rowId }) => ({
        rowId, outcome: 'error' as const, code: 'PROVISIONING_RETRY',
      })));
      break;
    }
  }
  const emails = new Map(input.users.map(({ rowId, email }) => [rowId, email]));
  const created = allResults.filter((result) => result.outcome === 'created' && result.uid);
  for (let start = 0; start < created.length; start += 4) {
    await Promise.all(created.slice(start, start + 4).map(async (result) => {
      const email = emails.get(result.rowId);
      if (!email) return;
      try {
        await kirimResetPassword(email);
      } catch {
        result.activationEmailFailed = true;
      }
    }));
  }
  const byRowId = new Map(allResults.map((result) => [result.rowId, result]));
  return input.users.map(({ rowId }) => byRowId.get(rowId) ?? { rowId, outcome: 'error', code: 'PROVISIONING_RETRY' });
}

function parseFiniteOrDefault(raw: unknown, fallback: number): number {
  const num = Number(raw);
  return Number.isFinite(num) ? num : fallback;
}

export async function commitBulkLaboratorium(
  actor: ProfilPengguna,
  courseId: string,
  courseNama: string,
  acceptedRows: BulkRowItem<LabRowData>[],
): Promise<{ successCount: number; errors: string[]; committedRowIds: string[] }> {
  if (actor.role !== 'aslab') {
    throw new Error('Hanya Aslab yang berwenang mengeksekusi bulk laboratorium.');
  }

  const db = getFirebaseDb();
  let batch = writeBatch(db);
  const errors: string[] = [];
  const committedRowIds: string[] = [];
  let pending: BulkRowItem<LabRowData>[] = [];

  async function commitPending() {
    try {
      await batch.commit();
      committedRowIds.push(...pending.map(({ id }) => id));
    } catch {
      const indexes = pending.map(({ index }) => index).join(', ');
      errors.push(`Penyimpanan baris ${indexes} belum terkonfirmasi. Periksa daftar laboratorium sebelum mengulang.`);
      return false;
    }
    batch = writeBatch(db);
    pending = [];
    return true;
  }

  for (const row of acceptedRows) {
    if (row.status !== 'accepted' || !row.isValid) continue;

    const { data } = row;
    const labRef = doc(collection(db, 'laboratories'));
    const labId = labRef.id;

    const labDoc = {
      id: labId,
      courseId,
      courseNama,
      nama: data.nama.trim(),
      kode: data.kode.trim(),
      gedung: data.gedung.trim(),
      latitude: Number(data.latitude),
      longitude: Number(data.longitude),
      radiusMeters: Number(data.radiusMeters),
      gracePeriodMinutes: parseFiniteOrDefault(data.gracePeriodMinutes, 15),
      lateFineAmount: parseFiniteOrDefault(data.lateFineAmount, 10000),
      kapasitas: Number(data.kapasitas),
      aktif: true,
      asprakUids: [],
      createdBy: actor.uid,
      updatedBy: actor.uid,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };

    batch.set(labRef, labDoc);

    pending.push(row);
    // Alokasi aturan Firestore maksimal 20 akses dokumen per batch.
    if (pending.length === 6 && !await commitPending()) break;
  }

  if (errors.length === 0 && pending.length > 0) {
    await commitPending();
  }

  return { successCount: committedRowIds.length, errors, committedRowIds };
}

export async function commitBulkPraktikan(
  actor: ProfilPengguna,
  labId: string,
  acceptedRows: BulkRowItem<PraktikanRowData>[],
  options: { courseId: string; classId?: string; provisionUsers?: ProvisionUsersFn },
): Promise<{ successCount: number; errors: string[]; committedRowIds: string[] }> {
  if (actor.role !== 'aslab') {
    throw new Error('Hanya Aslab yang berwenang mengeksekusi bulk praktikan.');
  }

  const validRows = acceptedRows.filter(
    (row) => row.status === 'accepted' && row.isValid,
  );
  if (validRows.length === 0) {
    return { successCount: 0, errors: [], committedRowIds: [] };
  }

  const provisionFn = options.provisionUsers ?? provisionBulkUsersViaBackend;
  const courseId = options.courseId;
  const classId = options.classId ?? labId;
  const results = await provisionFn({
    courseId,
    ...(labId.trim() ? { labId } : {}),
    classId,
    users: validRows.map((row) => ({
      rowId: row.id,
      role: 'praktikan',
      email: row.data.email.trim().toLowerCase(),
      nama: row.data.nama.trim(),
      nim: row.data.nim.trim(),
    })),
  });

  const resultByRowId = new Map(results.map((r) => [r.rowId, r]));
  const db = getFirebaseDb();
  const errors: string[] = [];
  const members: { rowId: string; index: number; uid: string; nim: string; nama: string }[] = [];
  const committedRowIds: string[] = [];

  for (const row of validRows) {
    const res = resultByRowId.get(row.id);
    if (!res || (res.outcome !== 'created' && res.outcome !== 'existing') || !res.uid) {
      errors.push(
        `Baris ${row.index} (${row.data.email}): ${res?.code ?? 'PROVISIONING_FAILED'}`,
      );
      continue;
    }

    const uid = res.uid;
    const nim = row.data.nim.trim();
    members.push({ rowId: row.id, index: row.index, uid, nim, nama: row.data.nama.trim() });
    if (res.activationEmailFailed) {
      errors.push(`Baris ${row.index}: email aktivasi gagal dikirim. Pengguna dapat memakai Lupa password.`);
    }
  }

  // Satu akses profil per anggota, ditambah profil Aslab dan dokumen kelas.
  for (let start = 0; start < members.length; start += 15) {
    const chunk = members.slice(start, start + 15);
    try {
      await runTransaction(db, async (tx) => {
        const refs = chunk.map(({ uid }) => doc(db, 'classMembers', `${classId}_${uid}`));
        const snapshots = await Promise.all(refs.map((ref) => tx.get(ref)));
        chunk.forEach(({ uid, nim, nama }, index) => {
          tx.set(refs[index], {
            uid, nim, nama,
            classId,
            active: true,
            ...(snapshots[index].exists() ? {} : { createdAt: serverTimestamp() }),
            updatedAt: serverTimestamp(),
          }, { merge: true });
        });
      });
    } catch {
      errors.push(`Penyimpanan baris ${chunk.map(({ index }) => index).join(', ')} belum terkonfirmasi. Coba lagi.`);
      break;
    }
    committedRowIds.push(...chunk.map(({ rowId }) => rowId));
  }

  return { successCount: committedRowIds.length, errors, committedRowIds };
}

export async function commitBulkAsprak(
  actor: ProfilPengguna,
  classId: string,
  courseId: string,
  acceptedRows: BulkRowItem<AsprakRowData>[],
  options?: { provisionUsers?: ProvisionUsersFn },
): Promise<{ successCount: number; errors: string[]; committedRowIds: string[] }> {
  if (actor.role !== 'aslab') {
    throw new Error('Hanya Aslab yang berwenang mengeksekusi bulk asprak.');
  }
  if (!classId.trim() || !courseId.trim()) {
    throw new Error('Pilih kelas dalam mata kuliah yang dikelola.');
  }

  const validRows = acceptedRows.filter(
    (row) => row.status === 'accepted' && row.isValid,
  );
  if (validRows.length === 0) {
    return { successCount: 0, errors: [], committedRowIds: [] };
  }

  const provisionFn = options?.provisionUsers ?? provisionBulkUsersViaBackend;
  const results = await provisionFn({
    courseId,
    classId,
    users: validRows.map((row) => ({
      rowId: row.id,
      role: 'asprak',
      email: row.data.email.trim().toLowerCase(),
      nama: row.data.nama.trim(),
      nip: row.data.nip.trim(),
    })),
  });

  const resultByRowId = new Map(results.map((r) => [r.rowId, r]));
  const db = getFirebaseDb();
  const errors: string[] = [];
  const committedRowIds: string[] = [];
  const targets = new Map<string, { uid: string; nama: string; email: string; nip: string }>();

  for (const row of validRows) {
    const res = resultByRowId.get(row.id);
    if (!res || (res.outcome !== 'created' && res.outcome !== 'existing') || !res.uid) {
      errors.push(`Baris ${row.index} (${row.data.email}): ${res?.code ?? 'PROVISIONING_FAILED'}`);
      continue;
    }
    targets.set(res.uid, { uid: res.uid, ...row.data });
    committedRowIds.push(row.id);
    if (res.activationEmailFailed) {
      errors.push(`Baris ${row.index}: email aktivasi gagal dikirim. Pengguna dapat memakai Lupa password.`);
    }
  }

  if (targets.size > 0) {
    const classRef = doc(db, 'classes', classId);
    await runTransaction(db, async (tx) => {
      await tx.get(classRef);
      const assignments = await Promise.all([...targets.values()].map(async (asprak) => ({
        asprak, pair: await readClassAssignmentPair(tx, classId, asprak.uid),
      })));
      for (const { asprak, pair } of assignments) {
        activateClassAssignmentPair(tx, pair, classId, courseId, asprak, actor.uid);
      }
      tx.update(classRef, {
        asprakUids: arrayUnion(...targets.keys()),
        updatedAt: serverTimestamp(),
        updatedBy: actor.uid,
      });
    });
  }

  return { successCount: committedRowIds.length, errors, committedRowIds };
}

/**
 * Transfers class membership within one course without changing schedules.
 */
export async function transferPraktikan(
  actor: ProfilPengguna,
  fromClassId: string,
  toClassId: string,
  member: { id?: string; classId?: string; uid: string; nim: string; nama: string; email?: string },
  options?: { courseId: string; labId: string; provisionUsers?: ProvisionUsersFn },
): Promise<void> {
  if (actor.role !== 'aslab') {
    throw new Error('Hanya Aslab yang berwenang memindahkan praktikan.');
  }
  if (fromClassId === toClassId) {
    throw new Error('Kelas tujuan harus berbeda dengan kelas asal.');
  }

  let uid = member.uid.trim();
  if (member.email && options?.provisionUsers) {
    const res = await options.provisionUsers({
      courseId: options.courseId,
      labId: options.labId,
      classId: toClassId,
      users: [
        {
          rowId: 'transfer-praktikan',
          role: 'praktikan',
          email: member.email.trim().toLowerCase(),
          nama: member.nama.trim(),
          nim: member.nim.trim(),
        },
      ],
    });
    if (res[0]?.uid) uid = res[0].uid;
  }
  if (!uid) {
    throw new Error('UID praktikan tidak valid untuk pemindahan.');
  }

  const db = getFirebaseDb();
  const oldDocId =
    member.id ||
    (member.classId ? `${member.classId}_${uid}` : `${fromClassId}_${uid}`);
  const oldRef = doc(db, 'classMembers', oldDocId);
  const newRef = doc(db, 'classMembers', `${toClassId}_${uid}`);
  await runTransaction(db, async (tx) => {
    const [source, existingDest, originClass, targetClass] = await Promise.all([
      tx.get(oldRef), tx.get(newRef), tx.get(doc(db, 'classes', fromClassId)), tx.get(doc(db, 'classes', toClassId)),
    ]);
    const origin = originClass.data();
    const target = targetClass.data();
    if (!origin?.praktikumId || !target || origin.praktikumId !== target.praktikumId
      || origin.archived === true || origin.aktif === false || target.archived === true || target.aktif === false) {
      throw new Error('Kelas asal dan tujuan harus aktif dan berasal dari mata kuliah yang sama.');
    }
    const membership = source.data();
    if (membership?.uid !== uid || membership.classId !== fromClassId || membership.active !== true) {
      throw new Error('Keanggotaan Praktikan asal sudah tidak aktif atau tidak dapat diverifikasi.');
    }
    tx.update(oldRef, {
      active: false,
      updatedAt: serverTimestamp(),
      ...(oldDocId !== `${fromClassId}_${uid}` ? { transferredToClassId: toClassId } : {}),
    });
    const fields = {
      nama: member.nama,
      nim: member.nim,
      active: true,
      updatedAt: serverTimestamp(),
    };
    if (existingDest.exists()) tx.update(newRef, fields);
    else tx.set(newRef, { ...fields, classId: toClassId, uid, createdAt: serverTimestamp() });
  });
}

/**
 * Transfers an asprak from class A to class B atomically within the same course without touching schedules.
 */
export async function transferAsprak(
  actor: ProfilPengguna,
  fromClassId: string,
  toClassId: string,
  asprak: { uid: string; nip: string; nama: string; email?: string; courseId?: string },
  options?: { provisionUsers?: ProvisionUsersFn; targetCourseId?: string },
): Promise<void> {
  if (actor.role !== 'aslab') {
    throw new Error('Hanya Aslab yang berwenang memindahkan asprak.');
  }
  if (fromClassId === toClassId) {
    throw new Error('Kelas tujuan harus berbeda dengan kelas asal.');
  }
  const targetCourseId = options?.targetCourseId ?? asprak.courseId;
  if (!targetCourseId) throw new Error('Mata kuliah kelas tujuan tidak tersedia.');

  let uid = asprak.uid.trim();
  if (asprak.email && options?.provisionUsers) {
    const res = await options.provisionUsers({
      courseId: targetCourseId,
      classId: toClassId,
      users: [
        {
          rowId: 'transfer-asprak',
          role: 'asprak',
          email: asprak.email.trim().toLowerCase(),
          nama: asprak.nama.trim(),
          nip: asprak.nip.trim(),
        },
      ],
    });
    if (res[0]?.uid) uid = res[0].uid;
  }
  if (!uid) {
    throw new Error('UID asprak tidak valid untuk pemindahan.');
  }

  const db = getFirebaseDb();
  const oldClassRef = doc(db, 'classes', fromClassId);
  const newClassRef = doc(db, 'classes', toClassId);
  await runTransaction(db, async (tx) => {
    const [originSnap, targetSnap] = await Promise.all([tx.get(oldClassRef), tx.get(newClassRef)]);
    const origin = originSnap.data();
    const target = targetSnap.data();
    if (origin && target && (
      !origin.praktikumId || origin.praktikumId !== target.praktikumId
      || origin.archived === true || origin.aktif === false
      || target.archived === true || target.aktif === false
    )) {
      throw new Error('Kelas asal dan tujuan harus aktif dan berasal dari mata kuliah yang sama.');
    }
    const [source, destination] = await Promise.all([
      readClassAssignmentPair(tx, fromClassId, uid),
      readClassAssignmentPair(tx, toClassId, uid),
    ]);
    if (!source.active.length) throw new Error('Penugasan Asprak asal sudah tidak aktif.');
    for (const assignment of source.active) {
      tx.update(assignment.ref, {
        active: false,
        transferredTo: toClassId,
        updatedAt: serverTimestamp(),
        updatedBy: actor.uid,
      });
    }
    activateClassAssignmentPair(tx, destination, toClassId, targetCourseId, { ...asprak, uid }, actor.uid, fromClassId);
    tx.update(oldClassRef, {
      asprakUids: arrayRemove(uid),
      updatedAt: serverTimestamp(),
      updatedBy: actor.uid,
    });
    tx.update(newClassRef, {
      asprakUids: arrayUnion(uid),
      updatedAt: serverTimestamp(),
      updatedBy: actor.uid,
    });
  });
}

export async function fetchActiveClasses(courseId?: string) {
  const db = getFirebaseDb();
  const classes = collection(db, 'classes');
  const snapshot = await getDocs(courseId ? query(classes, where('praktikumId', '==', courseId)) : classes);
  return snapshot.docs.flatMap((item) => {
    const data = item.data();
    return data.archived === true || data.aktif === false || !data.praktikumId ? [] : [{
      id: item.id, nama: String(data.nama ?? data.name ?? item.id), courseId: String(data.praktikumId),
      legacyLabId: typeof data.labId === 'string' ? data.labId : undefined,
    }];
  });
}

export async function fetchClassMembers(classId: string): Promise<ClassMember[]> {
  const db = getFirebaseDb();
  const q = query(
    collection(db, 'classMembers'),
    where('classId', '==', classId),
    where('active', '==', true),
  );
  const snap = await getDocs(q);
  const byUid = new Map<string, ClassMember>();
  for (const d of snap.docs) {
    const item = { ...(d.data() as ClassMember), id: d.id };
    if (!byUid.has(item.uid)) {
      byUid.set(item.uid, item);
    }
  }
  return Array.from(byUid.values());
}

async function getActiveClassAssignments(classId: string, uid?: string) {
  const db = getFirebaseDb();
  const assignments = collection(db, 'classAssignments');
  const filters = [where('classId', '==', classId), where('active', '==', true), ...(uid ? [where('uid', '==', uid)] : [])];
  const current = await getDocsFromServer(query(assignments, ...filters));
  return current.docs;
}

export async function fetchClassAspraks(classId: string): Promise<ClassAssignment[]> {
  const db = getFirebaseDb();
  const [assignments, classSnap] = await Promise.all([
    getActiveClassAssignments(classId),
    getDoc(doc(db, 'classes', classId)),
  ]);
  const summary = classSnap.data()?.asprakUids;
  const candidates: string[] = Array.isArray(summary) ? summary.filter((value) => typeof value === 'string') : [];
  const profiles = assignments.some((item) => !item.data()?.uid) || candidates.length
    ? await fetchAvailableAspraks() : [];
  const byId = new Map(profiles.map((item) => [`${classId}_${item.uid}`, item]));
  const seen = new Set(assignments.map((item) => item.id));
  const sparse = await Promise.all(candidates.filter((uid) => !seen.has(`${classId}_${uid}`))
    .map((uid) => getDoc(doc(db, 'classAssignments', `${classId}_${uid}`))));
  const byUid = new Map<string, ClassAssignment>();
  for (const d of [...assignments, ...sparse]) {
    const data = d.data();
    const profile = byId.get(d.id);
    const uid = data?.uid ?? profile?.uid;
    if (!uid || data?.active !== true || data?.classId !== classId) continue;
    const item = { ...profile, ...data, uid, classId, id: d.id } as ClassAssignment;
    if (!byUid.has(item.uid) || d.id === `${classId}_${item.uid}`) {
      byUid.set(item.uid, item);
    }
  }
  return Array.from(byUid.values());
}

/** @deprecated Gunakan `fetchClassAspraks`. */
export const fetchLabAspraks = fetchClassAspraks;

export interface AvailableAsprak {
  uid: string;
  nama: string;
  email: string;
  nip: string;
  role: string;
}

export async function fetchAvailableAspraks(): Promise<AvailableAsprak[]> {
  const db = getFirebaseDb();
  const q = query(
    collection(db, 'users'),
    where('role', 'in', ['asprak', 'asisten']),
  );
  const snap = await getDocs(q);
  return snap.docs
    .map((d) => {
      const data = d.data() as Record<string, unknown>;
      return {
        uid: String(data.uid ?? d.id),
        nama: String(data.nama ?? 'Tanpa Nama'),
        email: String(data.email ?? ''),
        nip: String(data.nip ?? data.nim ?? ''),
        role: String(data.role ?? 'asprak'),
      };
    })
    .sort((a, b) => a.nama.localeCompare(b.nama, 'id'));
}

async function readClassAssignmentPair(tx: Transaction, classId: string, uid: string) {
  const canonicalId = `${classId}_${uid}`;
  const docs = await getActiveClassAssignments(classId, uid);
  const refs = new Map(docs.map(({ ref }) => [ref.id, ref]));
  if (!refs.has(canonicalId)) {
    refs.set(canonicalId, doc(getFirebaseDb(), 'classAssignments', canonicalId));
  }
  const snapshots = await Promise.all([...refs.values()].map((ref) => tx.get(ref)));
  const active = snapshots.filter((snapshot) => {
    const assignment = snapshot.data();
    if (assignment?.active !== true) return false;
    if (assignment.uid !== uid && !(assignment.uid === undefined && snapshot.ref.id === canonicalId)) return false;
    return assignment.classId === classId;
  });
  return { active, canonical: snapshots.find((snapshot) => snapshot.ref.id === canonicalId) };
}

function activateClassAssignmentPair(
  tx: Transaction,
  pair: { active: DocumentSnapshot<DocumentData>[]; canonical?: DocumentSnapshot<DocumentData> },
  classId: string,
  courseId: string,
  asprak: { uid: string; nama: string; email?: string; nip?: string },
  actorUid: string,
  transferredFrom?: string,
) {
  const canonical = pair.canonical;
  if (!canonical) throw new Error('Penugasan kanonis tidak tersedia.');
  const payload = {
    classId,
    courseId,
    uid: asprak.uid,
    nama: asprak.nama.trim(),
    email: (asprak.email ?? '').trim().toLowerCase(),
    nip: (asprak.nip ?? '').trim(),
    active: true,
    assignedBy: actorUid,
    updatedAt: serverTimestamp(),
    ...(transferredFrom ? { transferredFrom } : {}),
  };
  if (canonical.exists()) {
    tx.update(canonical.ref, payload);
  } else {
    tx.set(canonical.ref, { ...payload, id: canonical.ref.id, createdAt: serverTimestamp() });
  }

  for (const assignment of pair.active) {
    if (assignment.ref.id === canonical.ref.id) continue;
    tx.update(assignment.ref, { active: false, updatedAt: serverTimestamp(), updatedBy: actorUid });
  }
}

export async function assignSingleAsprakToClass(
  actor: ProfilPengguna,
  classId: string,
  courseId: string,
  asprak: { uid: string; nama: string; email: string; nip?: string },
): Promise<void> {
  if (actor.role !== 'aslab') {
    throw new Error('Hanya Aslab yang berwenang menugaskan Asprak ke kelas.');
  }
  if (!classId.trim() || !courseId.trim()) throw new Error('Pilih kelas dalam mata kuliah yang dikelola.');
  const db = getFirebaseDb();
  const classRef = doc(db, 'classes', classId);
  await runTransaction(db, async (tx) => {
    await tx.get(classRef);
    const pair = await readClassAssignmentPair(tx, classId, asprak.uid);
    activateClassAssignmentPair(tx, pair, classId, courseId, asprak, actor.uid);
    tx.update(classRef, {
      asprakUids: arrayUnion(asprak.uid),
      updatedAt: serverTimestamp(),
      updatedBy: actor.uid,
    });
  });
}

export async function unassignAsprakFromClass(
  actor: ProfilPengguna,
  classId: string,
  asprakUid: string,
): Promise<void> {
  if (actor.role !== 'aslab') {
    throw new Error('Hanya Aslab yang berwenang mencopot Asprak dari kelas.');
  }
  if (typeof asprakUid !== 'string' || !asprakUid.trim()) throw new Error('UID Asprak tidak dapat diverifikasi.');
  const db = getFirebaseDb();
  const classRef = doc(db, 'classes', classId);
  await runTransaction(db, async (tx) => {
    // All assignment writers update the class summary. A concurrent write forces this transaction to retry the query.
    await tx.get(classRef);
    const { active } = await readClassAssignmentPair(tx, classId, asprakUid);
    for (const assignment of active) {
      tx.update(assignment.ref, {
        active: false,
        updatedAt: serverTimestamp(),
        updatedBy: actor.uid,
      });
    }

    tx.update(classRef, {
      asprakUids: arrayRemove(asprakUid),
      updatedAt: serverTimestamp(),
      updatedBy: actor.uid,
    });
  });
}

/** @deprecated Gunakan `assignSingleAsprakToClass`. */
export const assignSingleAsprakToLab = assignSingleAsprakToClass;

/** @deprecated Gunakan `unassignAsprakFromClass`. */
export const unassignAsprakFromLab = unassignAsprakFromClass;
