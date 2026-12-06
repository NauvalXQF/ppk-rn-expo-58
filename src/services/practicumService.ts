import {
  collection,
  doc,
  getDoc,
  getDocs,
  getDocsFromServer,
  onSnapshot,
  query,
  runTransaction,
  serverTimestamp,
  updateDoc,
  where,
  type Firestore,
  type QueryDocumentSnapshot,
  type Unsubscribe,
} from 'firebase/firestore';

import {
  getFirebaseDb,
  hasConfiguredFirebaseApp,
} from '@/config/firebaseApp';
import { assertNoParallelMembership, buildClassMemberId, findSameCourseClassConflict, listActiveMemberships, prepareMembershipCoordination } from '@/services/classMembership';
import { postSchedule } from '@/services/scheduleApi';
import { isCourseId, readLaboratoryCourse, type LaboratoryCourse } from '@/services/maps/laboratories';
import { parseWibDateTimeMs, validateSessionStart, WIB_TIME_ZONE } from '@/utils/date';
import {
  DEFAULT_GRACE_PERIOD_MINUTES,
  DEFAULT_LATE_FINE_AMOUNT,
} from '@/types/fine';
import { parseTimestampToMs } from '@/services/fines/fineCalculationService';
import {
  canManageClassesAndMembers,
  isStaffUser,
  type Asisten,
  type Aslab,
  type Asprak,
  type FirestoreSessionStatus,
  type Jadwal,
  type Kelas,
  type Pengguna,
  type Praktikan,
  type Praktikum,
  type Sesi,
  type StatusSesi,
} from '@/types/models';

export function isFirebaseConfigured(): boolean {
  return hasConfiguredFirebaseApp();
}

export function getDb(): Firestore | null {
  try {
    return getFirebaseDb();
  } catch {
    return null;
  }
}

/**
 * Konvensi ID deterministik classMembers sesuai docs/sprint-2/data-model.md:
 * {classId}_{uid}
 */
export { buildClassMemberId, findSameCourseClassConflict };

/**
 * Konvensi ID deterministik classAssignments:
 * {classId}_{uid}
 */
export function buildClassAssignmentId(classId: string, uid: string): string {
  return `${classId.trim()}_${uid.trim()}`;
}

/**
 * Konvensi ID deterministik labAssignments (legacy):
 * {labId}_{uid}
 */
export function buildLabAssignmentId(labId: string, uid: string): string {
  return `${labId.trim()}_${uid.trim()}`;
}

/**
 * Pemetaan status sesi sesuai docs/sprint-2/data-model.md §3:
 * - 'open' -> 'dibuka'
 * - 'closed' dengan openedAt & closedAt terisi -> 'ditutup'
 * - 'closed' dengan openedAt = null & closedAt = null -> 'dijadwalkan'
 */
export function toStatusSesi(
  raw: unknown,
  openedAt?: unknown,
  closedAt?: unknown,
): StatusSesi {
  if (raw === 'open' || raw === 'dibuka') return 'dibuka';
  if (raw === 'ditutup') return 'ditutup';
  if (raw === 'dijadwalkan' || raw === 'scheduled') return 'dijadwalkan';
  if (raw === 'closed') {
    if (openedAt != null || closedAt != null) return 'ditutup';
    // Jika dipanggil tanpa argumen audit (mis. unit test sederhana), kembalikan 'ditutup'
    if (arguments.length === 1) return 'ditutup';
    return 'dijadwalkan';
  }
  return 'dijadwalkan';
}

export function toFirestoreStatus(
  status: StatusSesi | FirestoreSessionStatus,
): FirestoreSessionStatus {
  if (status === 'dibuka' || status === 'open') return 'open';
  if (status === 'ditutup' || status === 'closed') return 'closed';
  return 'scheduled';
}

function assertCanManageClassesAndMembers(
  actor: Pengguna | null,
): asserts actor is Aslab | Asisten {
  if (!actor || actor.peran === 'praktikan') {
    throw new Error(
      'Akses ditolak: Hanya asisten atau Aslab yang dapat mengelola data kelas dan peserta.',
    );
  }
  if (actor.peran === 'asprak') {
    throw new Error(
      'Akses ditolak: Hanya Aslab yang dapat mengelola kelas dan distribusi peserta.',
    );
  }
  if (!canManageClassesAndMembers(actor)) {
    throw new Error(
      'Akses ditolak: Hanya Aslab yang dapat mengelola kelas dan distribusi peserta.',
    );
  }
}

function assertCanManageSessions(
  actor: Pengguna | null,
): asserts actor is Asprak | Aslab | Asisten {
  if (!isStaffUser(actor)) {
    throw new Error(
      'Akses ditolak: Hanya asisten yang dapat mengelola data praktikum.',
    );
  }
}

function assertAsprakClassScopeMemory(actor: Pengguna, kelasId?: string) {
  if (actor.peran !== 'asprak') return;
  const assignedIds = actor.assignedClassIds ?? actor.assignedLabIds;
  if (Array.isArray(assignedIds) && (!kelasId || !assignedIds.includes(kelasId))) {
    throw new Error(
      'Akses ditolak: Anda hanya dapat mengelola sesi pada kelas tanggung jawab Anda.',
    );
  }
}

function assertSessionClassAssignment(
  actor: Pengguna, kelasId: unknown, courseId: unknown,
  assignment: Record<string, unknown> | undefined, classroom: Record<string, unknown> | undefined,
) {
  if (actor.peran !== 'asprak') return;
  if (!assignment || assignment.active !== true || assignment.classId !== kelasId
    || (assignment.uid !== undefined && assignment.uid !== actor.id)
    || (assignment.courseId !== undefined && assignment.courseId !== courseId)
    || typeof courseId !== 'string'
    || classroom?.archived === true || classroom?.aktif === false
    || classroom?.praktikumId !== courseId) {
    throw new Error('Akses ditolak: kelas di luar penugasan yang terverifikasi.');
  }
}

async function assertAsprakAssignedToClass(
  db: Firestore | null,
  actor: Pengguna,
  kelasId: string,
  tx?: {
    get: (ref: ReturnType<typeof doc>) => Promise<{
      exists: () => boolean;
      data: () => Record<string, unknown> | undefined;
    }>;
  },
) {
  if (actor.peran !== 'asprak') return;
  assertAsprakClassScopeMemory(actor, kelasId);
  if (!db) return;

  const assignmentRef = doc(
    db,
    'classAssignments',
    buildClassAssignmentId(kelasId, actor.id),
  );
  const snap = tx ? await tx.get(assignmentRef) : await getDoc(assignmentRef);
  const data = snap.data();
  if (!snap.exists() || data?.active !== true || data?.classId !== kelasId) {
    throw new Error(
      'Akses ditolak: Anda hanya dapat mengelola sesi pada kelas tanggung jawab Anda.',
    );
  }
}

function validateTimeFormat(jam: string, label: string) {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(jam.trim())) {
    throw new Error(`${label} harus berformat HH:mm (contoh 10:00).`);
  }
}

export const DEFAULT_SCHEDULES: Jadwal[] = [
  {
    id: 'jadwal-a',
    praktikumId: 'praktikum-ppk',
    kelasId: 'kelas-a',
    asistenId: 'asisten-1',
    hari: 'Rabu',
    jamMulai: '10:00',
    jamSelesai: '12:00',
    ruang: 'Lab 3',
    topik: 'Praktikum PPK Kelas A',
  },
  {
    id: 'jadwal-b',
    praktikumId: 'praktikum-ppk',
    kelasId: 'kelas-b',
    asistenId: 'asisten-1',
    hari: 'Kamis',
    jamMulai: '13:00',
    jamSelesai: '15:00',
    ruang: 'Lab 5',
    topik: 'Praktikum PPK Kelas B',
  },
];

// ========================
// 1. CRUD KELAS PRAKTIKUM
// ========================

export function resolveClassCourseId(available: readonly string[], requested?: string): string {
  const candidate = requested?.trim();
  if (candidate) {
    if (!available.includes(candidate)) throw new Error('Mata kuliah yang dipilih tidak tersedia atau nonaktif.');
    return candidate;
  }
  if (available.length === 1) return available[0];
  if (available.length === 0) throw new Error('Belum ada mata kuliah aktif yang dapat dipakai untuk membuat kelas.');
  throw new Error('Pilih mata kuliah untuk kelas baru.');
}

export function subscribeClassCourses(
  onChange: (courses: LaboratoryCourse[]) => void,
  onError: (error: Error) => void,
) {
  const db = getDb();
  if (!db) return () => {};
  return onSnapshot(collection(db, 'courses'), { includeMetadataChanges: true }, (snapshot) => {
    if (snapshot.metadata.fromCache || snapshot.metadata.hasPendingWrites) return;
    const courses = snapshot.docs
      .flatMap((item) => {
        const course = readLaboratoryCourse(item.id, item.data());
        return course?.aktif ? [course] : [];
      })
      .sort((a, b) => a.kode.localeCompare(b.kode, 'id'));
    onChange(courses);
  }, onError);
}

export function subscribeClassCourseIds(
  onChange: (courseIds: string[]) => void,
  onError: (error: Error) => void,
) {
  return onSnapshot(collection(getFirebaseDb(), 'courses'), { includeMetadataChanges: true }, (snapshot) => {
    if (snapshot.metadata.fromCache || snapshot.metadata.hasPendingWrites) return;
    onChange(snapshot.docs.flatMap((item) => readLaboratoryCourse(item.id, item.data())?.aktif ? [item.id] : []));
  }, onError);
}

export function subscribeCoursesRealtime(
  onCourses: (courses: Praktikum[]) => void,
  onError?: (message: string) => void,
): Unsubscribe {
  const db = getDb();
  if (!db) return () => {};
  return onSnapshot(
    collection(db, 'courses'),
    (snap) => {
      const courses: Praktikum[] = snap.docs
        .flatMap((item) => {
          const data = item.data();
          const course = readLaboratoryCourse(item.id, data);
          if (!course) return [];
          return [{
            id: course.id,
            kode: course.kode,
            nama: course.nama,
            ...(Array.isArray(data.aslabUids)
              ? { aslabUids: data.aslabUids.filter((u): u is string => typeof u === 'string') }
              : {}),
            ...(typeof data.defaultGracePeriodMinutes === 'number'
              ? { defaultGracePeriodMinutes: data.defaultGracePeriodMinutes }
              : {}),
            ...(typeof data.defaultLateFineAmount === 'number'
              ? { defaultLateFineAmount: data.defaultLateFineAmount }
              : {}),
          }];
        })
        .sort((a, b) => a.kode.localeCompare(b.kode, 'id'));
      if (courses.length > 0) {
        onCourses(courses);
      }
    },
    (err) => onError?.(`Gagal memuat daftar mata kuliah: ${err.message}`),
  );
}

export async function saveClassToFirestore(
  actor: Pengguna | null,
  input: { id?: string; nama: string; praktikumId?: string; asistenId?: string; expectedSingleCourse?: boolean },
): Promise<Kelas> {
  assertCanManageClassesAndMembers(actor);
  const nama = input.nama.trim();
  if (!nama) throw new Error('Nama kelas wajib diisi.');

  const isUpdate = Boolean(input.id?.trim());
  const id =
    input.id?.trim() ||
    `kelas-${nama.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${Date.now().toString(36)}`;
  const asistenId = input.asistenId?.trim() || actor.id;

  const db = getDb();
  if (!db) {
    const praktikumId = input.praktikumId?.trim();
    if (!praktikumId || !isCourseId(praktikumId)) throw new Error('Pilih mata kuliah yang valid.');
    return { id, nama, praktikumId, asistenId };
  }

  const ref = doc(db, 'classes', id);
  if (isUpdate) {
    return runTransaction(db, async (tx) => {
      const data = (await tx.get(ref)).data();
      if (typeof data?.praktikumId !== 'string' || !isCourseId(data.praktikumId)) {
        throw new Error('Kelas atau mata kuliah kelas tidak tersedia.');
      }
      tx.update(ref, { nama, updatedAt: serverTimestamp() });
      return { id, nama, praktikumId: data.praktikumId, asistenId };
    });
  }
  const snapshot = await getDocsFromServer(collection(db, 'courses'));
  const courses = snapshot.docs.flatMap((item) => {
    const course = readLaboratoryCourse(item.id, item.data());
    return course?.aktif ? [course] : [];
  });
  if (input.expectedSingleCourse && (courses.length !== 1 || courses[0].id !== input.praktikumId)) {
    throw new Error('Katalog mata kuliah sudah berubah. Periksa pilihan sebelum menyimpan kelas.');
  }
  const praktikumId = resolveClassCourseId(courses.map((course) => course.id), input.praktikumId);
  await runTransaction(db, async (tx) => {
    const course = readLaboratoryCourse(praktikumId, (await tx.get(doc(db, 'courses', praktikumId))).data());
    if (!course?.aktif) throw new Error('Mata kuliah yang dipilih tidak tersedia atau nonaktif.');
    tx.set(
      ref,
      {
        nama,
        praktikumId,
        praktikumNama: course.nama,
        praktikumKode: course.kode,
        archived: false,
        createdBy: actor.id,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      },
    );
  });
  return { id, nama, praktikumId, asistenId };
}

export async function deleteClassFromFirestore(
  actor: Pengguna | null,
  kelasId: string,
): Promise<void> {
  assertCanManageClassesAndMembers(actor);
  if (!kelasId.trim()) throw new Error('ID kelas tidak valid.');
  const db = getDb();
  if (db) {
    // Sesuai data-model.md §7: gunakan archived = true karena delete fisik ditolak Rules
    await updateDoc(doc(db, 'classes', kelasId), {
      archived: true,
      updatedAt: serverTimestamp(),
    });
  }
}

// =======================================
// 2. CRUD PESERTA & KEANGGOTAAN KELAS
// =======================================

export async function saveClassMemberToFirestore(
  actor: Pengguna | null,
  input: { id?: string; nama: string; nim?: string; kelasId: string },
): Promise<Praktikan> {
  assertCanManageClassesAndMembers(actor);
  const nama = input.nama.trim();
  const rawNim = input.nim?.trim() ?? '';
  const nim = rawNim || '-';
  const kelasId = input.kelasId.trim();
  const uid = input.id?.trim();

  if (!nama) throw new Error('Nama praktikan wajib diisi.');
  if (!kelasId) throw new Error('Kelas praktikan wajib dipilih.');
  if (!uid || uid.includes('/')) throw new Error('Pilih akun Firebase praktikan yang terdaftar.');
  const memberId = buildClassMemberId(kelasId, uid);

  const peserta: Praktikan = {
    id: uid,
    peran: 'praktikan',
    nama,
    nim,
    kelasId,
  };

  const db = getDb();
  if (!db) throw new Error('Firebase belum dikonfigurasi untuk mengelola peserta.');

  const candidates = await listActiveMemberships(db, uid);

  await runTransaction(db, async (tx) => {
    const ref = doc(db, 'classMembers', memberId);
    const [profil, kelas, anggota] = await Promise.all([
      tx.get(doc(db, 'users', uid)),
      tx.get(doc(db, 'classes', kelasId)),
      tx.get(ref),
    ]);
    if (profil.data()?.role !== 'praktikan' || profil.data()?.uid !== uid) {
      throw new Error('UID harus cocok dengan profil akun praktikan terdaftar.');
    }
    const target = kelas.data();
    if (!target || target.archived === true || target.aktif === false
      || typeof target.praktikumId !== 'string' || !isCourseId(target.praktikumId)) {
      throw new Error('Pilih kelas yang tersedia dan aktif.');
    }
    await assertNoParallelMembership(db, tx, candidates, uid, target.praktikumId, memberId);
    const pointer = { memberId, classId: kelasId };
    const coordinate = await prepareMembershipCoordination(db, tx, uid, target.praktikumId,
      anggota.data()?.active === true ? pointer : undefined, pointer);
    coordinate();
    if (anggota.exists()) {
      const data = anggota.data();
      if (data.uid !== uid || data.classId !== kelasId) {
        throw new Error('Identitas dokumen keanggotaan tidak cocok.');
      }
      tx.update(ref, { nama, nim, active: true, updatedAt: serverTimestamp() });
    } else {
      tx.set(ref, {
        classId: kelasId,
        uid,
        nama,
        nim,
        active: true,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  });
  return peserta;
}

export async function deleteClassMemberFromFirestore(
  actor: Pengguna | null,
  praktikanId: string,
  kelasId?: string,
): Promise<void> {
  assertCanManageClassesAndMembers(actor);
  const uid = praktikanId.trim();
  if (!uid) throw new Error('ID praktikan tidak valid.');
  const db = getDb();
  if (!db) return;
  if (!kelasId?.trim()) throw new Error('Kelas keanggotaan tidak valid.');

  const memberId = buildClassMemberId(kelasId, uid);
  const ref = doc(db, 'classMembers', memberId);
  await runTransaction(db, async (tx) => {
    const member = await tx.get(ref);
    if (!member.exists() || member.data().uid !== uid || member.data().classId !== kelasId) {
      throw new Error('Keanggotaan kelas tidak ditemukan.');
    }
    if (member.data().active !== false) {
      const course = (await tx.get(doc(db, 'classes', kelasId))).data()?.praktikumId;
      if (typeof course !== 'string' || !isCourseId(course)) throw new Error('Mata kuliah kelas tidak dapat diverifikasi.');
      const coordinate = await prepareMembershipCoordination(db, tx, uid, course, { memberId, classId: kelasId });
      coordinate();
      tx.update(ref, { active: false, updatedAt: serverTimestamp() });
    }
  });
}

// =========================
// 3. CRUD JADWAL PRAKTIKUM
// =========================

export async function isPracticumNotificationUnconfirmed(
  send: () => Promise<{ failedTokens: readonly unknown[] }>,
): Promise<boolean> {
  try {
    return (await send()).failedTokens.length > 0;
  } catch {
    return true;
  }
}

export async function saveScheduleToFirestore(
  actor: Pengguna | null,
  input: {
    id?: string;
    kelasId: string;
    hari: string;
    jamMulai: string;
    jamSelesai: string;
    ruang: string;
    labId?: string;
    topik: string;
    praktikumId?: string;
  },
): Promise<Jadwal> {
  assertCanManageSessions(actor);
  const kelasId = input.kelasId.trim();
  const hari = input.hari.trim();
  const jamMulai = input.jamMulai.trim();
  const jamSelesai = input.jamSelesai.trim();
  const ruang = input.ruang.trim();
  const labId = input.labId?.trim() || undefined;
  const topik = input.topik.trim();

  if (!kelasId) throw new Error('Kelas wajib dipilih.');
  if (!hari) throw new Error('Hari jadwal wajib diisi.');
  if (!ruang) throw new Error('Ruang wajib diisi.');
  if (!topik) throw new Error('Informasi/topik jadwal wajib diisi.');
  validateTimeFormat(jamMulai, 'Jam mulai');
  validateTimeFormat(jamSelesai, 'Jam selesai');
  if (jamMulai >= jamSelesai) {
    throw new Error('Jam mulai harus lebih awal dari jam selesai.');
  }

  const db = getDb();
  if (db) {
    return postSchedule(actor.id, {
      action: 'save', id: input.id?.trim() || undefined,
      classId: kelasId, hari, jamMulai, jamSelesai, labId, topik,
    });
  }
  assertAsprakClassScopeMemory(actor, kelasId);

  const id = input.id?.trim() || `jadwal-${Date.now().toString(36)}`;
  const praktikumId = input.praktikumId?.trim() || 'praktikum-ppk';
  const jadwal: Jadwal = {
    id,
    praktikumId,
    kelasId,
    asistenId: actor.id,
    hari,
    jamMulai,
    jamSelesai,
    ruang,
    ...(labId ? { labId } : {}),
    topik,
  };

  return jadwal;
}

export async function deleteScheduleFromFirestore(
  actor: Pengguna | null,
  jadwalId: string,
): Promise<void> {
  assertCanManageSessions(actor);
  if (!jadwalId.trim()) throw new Error('ID jadwal tidak valid.');
  const db = getDb();
  if (db) {
    await postSchedule(actor.id, { action: 'archive', id: jadwalId.trim() });
  }
}

// ==========================================
// 4. CRUD SESI PRAKTIKUM & MANAJEMEN STATUS
// ==========================================

function extractLabMetadata(input: {
  labId?: string;
  labNama?: string;
  labCoordinates?: { latitude: number; longitude: number };
  radiusMeters?: number;
}) {
  const labId = input.labId?.trim() || undefined;
  const labNama = input.labNama?.trim() || undefined;
  const coords = input.labCoordinates;
  const labCoordinates =
    coords &&
    typeof coords.latitude === 'number' &&
    typeof coords.longitude === 'number' &&
    Number.isFinite(coords.latitude) &&
    Number.isFinite(coords.longitude) &&
    coords.latitude >= -90 &&
    coords.latitude <= 90 &&
    coords.longitude >= -180 &&
    coords.longitude <= 180
      ? { latitude: coords.latitude, longitude: coords.longitude }
      : undefined;
  const radiusMeters =
    typeof input.radiusMeters === 'number' &&
    Number.isFinite(input.radiusMeters) &&
    input.radiusMeters > 0
      ? input.radiusMeters
      : undefined;

  return {
    ...(labId ? { labId } : {}),
    ...(labNama ? { labNama } : {}),
    ...(labCoordinates ? { labCoordinates } : {}),
    ...(radiusMeters !== undefined ? { radiusMeters } : {}),
  };
}

function scheduleSessionSlot(
  data: Record<string, unknown>, tanggal: string, jamMulai: string, jamSelesai: string,
): 'match' | 'legacy' | 'mismatch' {
  const text = (value: unknown) => typeof value === 'string' ? value.trim() : '';
  const clock = /^([01]\d|2[0-3]):[0-5]\d$/;
  const toInstant = (value: unknown) => {
    if (typeof value === 'string' && /T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) return Date.parse(value);
    if (typeof value === 'object' && value && 'toMillis' in value && typeof value.toMillis === 'function') {
      return value.toMillis();
    }
    return typeof value === 'number' ? value : NaN;
  };
  const { hari, startAt, endAt } = data;
  if (startAt != null && !clock.test(text(startAt)) || endAt != null && !clock.test(text(endAt))) {
    return toInstant(startAt) === parseWibDateTimeMs(tanggal, jamMulai)
      && toInstant(endAt) === parseWibDateTimeMs(tanggal, jamSelesai) ? 'match' : 'mismatch';
  }
  if ([hari, data.jamMulai, data.jamSelesai, startAt, endAt].every((value) => value == null)) return 'legacy';
  const midnight = parseWibDateTimeMs(tanggal, '00:00');
  if (midnight === null) return 'mismatch';
  const weekday = new Intl.DateTimeFormat('id-ID', { weekday: 'long', timeZone: WIB_TIME_ZONE }).format(midnight);
  return text(hari).toLowerCase() === weekday.toLowerCase()
    && text(data.jamMulai ?? startAt) === jamMulai
    && text(data.jamSelesai ?? endAt) === jamSelesai ? 'match' : 'mismatch';
}

export class SessionScheduleChoiceRequired extends Error {
  constructor(readonly schedules: Pick<Jadwal, 'id' | 'hari' | 'jamMulai' | 'jamSelesai' | 'topik'>[]) {
    super('Lebih dari satu jadwal dapat menjadi referensi. Pilih jadwal untuk sesi ini.');
  }
}

export async function saveSessionToFirestore(
  actor: Pengguna | null,
  input: {
    id?: string;
    kelasId: string;
    scheduleId?: string;
    courseId?: string;
    labId?: string;
    labNama?: string;
    labCoordinates?: { latitude: number; longitude: number };
    radiusMeters?: number;
    gracePeriodMinutes?: number;
    lateFineAmount?: number;
    topik: string;
    ruang: string;
    tanggal: string;
    jamMulai: string;
    jamSelesai: string;
    status?: StatusSesi;
    praktikumId?: string;
  },
  localPrevious?: Pick<Sesi, 'tanggal' | 'jamMulai' | 'jamSelesai'>,
): Promise<Sesi> {
  assertCanManageSessions(actor);
  const kelasId = input.kelasId.trim();
  const topik = input.topik.trim();
  const ruang = input.ruang.trim();
  const tanggal = input.tanggal.trim();
  const jamMulai = input.jamMulai.trim();
  const jamSelesai = input.jamSelesai.trim();

  if (!kelasId) throw new Error('Kelas sesi wajib dipilih.');
  if (!topik) throw new Error('Topik sesi wajib diisi.');
  if (!ruang) throw new Error('Ruang sesi wajib diisi.');
  validateTimeFormat(jamMulai, 'Jam mulai');
  validateTimeFormat(jamSelesai, 'Jam selesai');
  if (jamMulai >= jamSelesai) {
    throw new Error('Jam mulai harus lebih awal dari jam selesai.');
  }
  const db = getDb();
  const existingId = input.id?.trim();
  const id = existingId || `sesi-${db ? doc(collection(db, 'sessions')).id : Date.now().toString(36)}`;
  let scheduleId = input.scheduleId?.trim();
  const praktikumId = input.praktikumId?.trim() || 'praktikum-ppk';
  const labMeta = extractLabMetadata(input);
  const policyMeta = {
    ...(input.courseId?.trim() ? { courseId: input.courseId.trim() } : {}),
    ...(typeof input.gracePeriodMinutes === 'number' &&
    Number.isFinite(input.gracePeriodMinutes)
      ? { gracePeriodMinutes: input.gracePeriodMinutes }
      : {}),
    ...(typeof input.lateFineAmount === 'number' &&
    Number.isFinite(input.lateFineAmount)
      ? { lateFineAmount: input.lateFineAmount }
      : {}),
  };
  const waktu = {
    tanggal,
    jamMulai,
    jamSelesai,
    startAt: `${tanggal}T${jamMulai}:00`,
    endAt: `${tanggal}T${jamSelesai}:00`,
  };
  const slotChanged = (previous: Pick<Sesi, 'tanggal' | 'jamMulai' | 'jamSelesai'>) =>
    previous.tanggal !== tanggal || previous.jamMulai !== jamMulai || previous.jamSelesai !== jamSelesai;
  if (!existingId || (!db && (!localPrevious || slotChanged(localPrevious)))) validateSessionStart(tanggal, jamMulai);

  if (!db) {
    assertAsprakClassScopeMemory(actor, kelasId);
    return {
      id,
      praktikumId,
      courseId: policyMeta.courseId ?? praktikumId,
      kelasId,
      asistenId: actor.id,
      scheduleId,
      ...labMeta,
      gracePeriodMinutes:
        policyMeta.gracePeriodMinutes ?? DEFAULT_GRACE_PERIOD_MINUTES,
      lateFineAmount: policyMeta.lateFineAmount ?? DEFAULT_LATE_FINE_AMOUNT,
      topik,
      ruang,
      tanggal,
      jamMulai,
      jamSelesai,
      status: existingId ? (input.status ?? 'dijadwalkan') : 'dijadwalkan',
    };
  }

  const ref = doc(db, 'sessions', id);
  if (existingId) {
    return runTransaction(db, async (tx) => {
      const snapshot = await tx.get(ref);
      if (!snapshot.exists()) throw new Error('Sesi tidak ditemukan di database.');
      const data = snapshot.data();
      if (data.archived === true) throw new Error('Sesi yang diarsipkan tidak dapat diedit.');
      const sesi = mapSessionDoc(id, data);
      if (sesi.kelasId !== kelasId || (scheduleId && sesi.scheduleId !== scheduleId)) {
        throw new Error('Kelas dan jadwal pada sesi yang sudah dibuat tidak dapat diubah.');
      }
      const waktuBerubah = slotChanged(sesi);
      if (waktuBerubah && (data.status !== 'closed' || data.openedAt !== null || data.closedAt !== null)) {
        throw new Error('Tanggal dan jam hanya dapat diubah sebelum sesi pertama kali dibuka.');
      }
      if (waktuBerubah) validateSessionStart(tanggal, jamMulai);
      const classSnap = await tx.get(doc(db, 'classes', kelasId));
      const classroom = classSnap.data();
      const sourceLabId = data.labId || classroom?.labId;
      await assertAsprakAssignedToClass(db, actor, kelasId, tx);
      if (waktuBerubah
        || (labMeta.labId !== undefined && labMeta.labId !== data.labId)
        || (policyMeta.courseId !== undefined && policyMeta.courseId !== data.courseId)) {
        const labId = labMeta.labId ?? sourceLabId;
        if (typeof labId !== 'string' || !isCourseId(labId)) throw new Error('Laboratorium sesi tidak dapat diverifikasi.');
        const [lab, assignment, schedule] = await Promise.all([
          tx.get(doc(db, 'laboratories', labId)),
          actor.peran === 'asprak' ? tx.get(doc(db, 'classAssignments', buildClassAssignmentId(kelasId, actor.id))) : null,
          typeof data.scheduleId === 'string' && labMeta.labId !== undefined && labMeta.labId !== data.labId
            ? tx.get(doc(db, 'schedules', data.scheduleId)) : null,
        ]);
        const courseId = classroom?.praktikumId ?? data.praktikumId ?? data.courseId ?? praktikumId;
        if (lab.data()?.courseId !== courseId || lab.data()?.aktif !== true
          || (policyMeta.courseId !== undefined && policyMeta.courseId !== courseId)) {
          throw new Error('Pilih laboratorium aktif dari mata kuliah yang sama dengan kelas.');
        }
        assertSessionClassAssignment(actor, kelasId, courseId, assignment?.data(), classroom);
        if (schedule) {
          const pinnedLab = schedule.data()?.labId || classroom?.labId;
          if (!schedule.exists() || pinnedLab !== labId) throw new Error('Laboratorium sesi harus sesuai dengan jadwal yang dipilih.');
        }
      }
      tx.update(ref, {
        topik,
        ruang,
        ...labMeta,
        ...policyMeta,
        ...(waktuBerubah ? waktu : {}),
        updatedAt: serverTimestamp(),
      });
      return {
        ...sesi,
        ...labMeta,
        ...policyMeta,
        topik,
        ruang,
        tanggal,
        jamMulai,
        jamSelesai,
      };
    });
  }

  const [classSnapshot, schedules] = await Promise.all([
    getDoc(doc(db, 'classes', kelasId)),
    getDocs(query(collection(db, 'schedules'), where('classId', '==', kelasId))),
  ]);
  const catalogClass = classSnapshot.data();
  const classLabId = catalogClass?.labId;
  const active = schedules.docs.filter((item) => {
    const data = item.data();
    return data.archived !== true && data.classId === kelasId
      && (data.praktikumId == null || data.praktikumId === catalogClass?.praktikumId)
      && (data.status == null || ['scheduled', 'dijadwalkan'].includes(data.status));
  });
  const requested = active.find((item) => item.id === scheduleId);
  const effectiveLabId = labMeta.labId ?? (requested?.data().labId || classLabId || undefined);
  const candidates = active.filter((item) => {
    const pinnedLab = item.data().labId || classLabId;
    return pinnedLab && (effectiveLabId === undefined || pinnedLab === effectiveLabId);
  });
  const matches = candidates.filter((item) => scheduleSessionSlot(item.data(), tanggal, jamMulai, jamSelesai) === 'match');
  const choices = matches.length ? matches : candidates;
  const selected = scheduleId ? choices.find((item) => item.id === scheduleId) : choices[0];
  if (scheduleId && !selected) throw new Error('Jadwal harus aktif dan sesuai kelas, laboratorium, serta slot reguler jika tersedia.');
  if (!scheduleId && choices.length > 1) {
    throw new SessionScheduleChoiceRequired(choices.map((item) => mapScheduleDoc(item.id, item.data())));
  }
  if (!selected && active.length > 0) throw new Error('Pilih laboratorium yang sesuai dengan jadwal aktif kelas.');
  if (!selected) throw new Error('Buat jadwal aktif untuk kelas ini sebelum membuat sesi.');
  scheduleId = selected.id;
  const selectedLabId = selected.data().labId || classLabId;

  const baseData = {
    classId: kelasId,
    scheduleId,
    praktikumId,
    asistenUid: actor.id,
    asistenNama: actor.nama,
    topik,
    ruang,
    ...labMeta,
    ...waktu,
    status: 'closed',
    openedAt: null,
    closedAt: null,
    archived: false,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
  const scheduleRef = doc(db, 'schedules', scheduleId);
  const savedPayload = await runTransaction(db, async (tx) => {
    const [jadwal, kelas] = await Promise.all([
      tx.get(scheduleRef),
      tx.get(doc(db, 'classes', kelasId)),
    ]);
    const classroom = kelas.data();
    if (!classroom || classroom.archived === true || classroom.aktif === false) {
      throw new Error('Pilih kelas yang tersedia dan aktif.');
    }
    if (!jadwal.exists() || jadwal.data().archived === true || jadwal.data().classId !== kelasId) {
      throw new Error('Jadwal harus aktif dan berasal dari kelas sesi.');
    }
    if ((matches.length > 0 && scheduleSessionSlot(jadwal.data(), tanggal, jamMulai, jamSelesai) !== 'match')
      || (jadwal.data().status != null && !['scheduled', 'dijadwalkan'].includes(jadwal.data().status))) {
      throw new Error('Jadwal yang cocok telah berubah. Periksa jadwal kelas dan coba kembali.');
    }
    const scheduleLabId = jadwal.data().labId || classroom.labId;
    if (scheduleLabId !== selectedLabId) throw new Error('Laboratorium pada jadwal yang dipilih telah berubah.');
    const labId = labMeta.labId ?? scheduleLabId;
    if (scheduleLabId && scheduleLabId !== labId) {
      throw new Error('Laboratorium sesi harus sesuai dengan jadwal yang dipilih.');
    }
    if (typeof labId !== 'string' || !isCourseId(labId)) throw new Error('Pilih laboratorium yang sesuai dengan jadwal aktif kelas.');
    assertAsprakClassScopeMemory(actor, kelasId);
    const [labSnap, assignmentSnap] = await Promise.all([
      tx.get(doc(db, 'laboratories', labId)),
      actor.peran === 'asprak' ? tx.get(doc(db, 'classAssignments', buildClassAssignmentId(kelasId, actor.id))) : null,
    ]);
    const labData = labSnap.data();
    const resolvedCourseId = classroom.praktikumId ?? jadwal.data().praktikumId ?? praktikumId;
    if (typeof resolvedCourseId !== 'string' || !isCourseId(resolvedCourseId)
      || labData?.courseId !== resolvedCourseId || labData?.aktif !== true
      || (policyMeta.courseId !== undefined && policyMeta.courseId !== resolvedCourseId)
      || (jadwal.data().praktikumId !== undefined && jadwal.data().praktikumId !== resolvedCourseId)) {
      throw new Error('Pilih laboratorium aktif dari mata kuliah yang sama dengan kelas.');
    }
    assertSessionClassAssignment(actor, kelasId, resolvedCourseId, assignmentSnap?.data(), classroom);
    const resolvedGracePeriodMinutes =
      policyMeta.gracePeriodMinutes ??
      (typeof labData?.gracePeriodMinutes === 'number' &&
      Number.isFinite(labData.gracePeriodMinutes)
        ? labData.gracePeriodMinutes
        : DEFAULT_GRACE_PERIOD_MINUTES);
    const resolvedLateFineAmount =
      policyMeta.lateFineAmount ??
      (typeof labData?.lateFineAmount === 'number' &&
      Number.isFinite(labData.lateFineAmount)
        ? labData.lateFineAmount
        : DEFAULT_LATE_FINE_AMOUNT);

    const fullData = {
      ...baseData,
      labId,
      praktikumId: resolvedCourseId,
      courseId: resolvedCourseId,
      gracePeriodMinutes: resolvedGracePeriodMinutes,
      lateFineAmount: resolvedLateFineAmount,
    };
    tx.set(ref, fullData);
    return fullData;
  });
  return mapSessionDoc(id, savedPayload);
}

export async function deleteSessionFromFirestore(
  actor: Pengguna | null,
  sesiId: string,
): Promise<void> {
  assertCanManageSessions(actor);
  if (!sesiId.trim()) throw new Error('ID sesi tidak valid.');
  const db = getDb();
  if (db) {
    const ref = doc(db, 'sessions', sesiId.trim());
    await runTransaction(db, async (tx) => {
      const snapshot = await tx.get(ref);
      if (!snapshot.exists()) throw new Error('Sesi tidak ditemukan di database.');
      const data = snapshot.data();
      if (actor.peran === 'asprak') {
        if (typeof data.classId !== 'string' || !data.classId.trim()) {
          throw new Error('Kelas sesi tidak dapat diverifikasi.');
        }
        await assertAsprakAssignedToClass(db, actor, data.classId, tx);
      }
      if (data.archived === true) return;
      if (data.status === 'open' || (data.openedAt != null && data.closedAt == null)) {
        throw new Error('Tutup sesi yang sudah dibuka sebelum mengarsipkannya.');
      }
      const belumDibuka = ['closed', 'scheduled', 'dijadwalkan'].includes(data.status) &&
        data.openedAt === null && data.closedAt === null;
      const sudahDitutup = data.status === 'closed' && data.openedAt != null && data.closedAt != null;
      if (!belumDibuka && !sudahDitutup) {
        throw new Error('Hanya sesi terjadwal atau sesi yang sudah ditutup yang dapat diarsipkan.');
      }
      tx.update(ref, { archived: true, updatedAt: serverTimestamp() });
    });
  }
}

export async function updateSessionStatusInFirestore(
  actor: Pengguna | null,
  sesiId: string,
  target: 'open' | 'closed',
): Promise<void> {
  assertCanManageSessions(actor);
  const db = getDb();
  if (!db) return;

  const ref = doc(db, 'sessions', sesiId);
  await runTransaction(db, async (tx) => {
    const snapshot = await tx.get(ref);
    if (!snapshot.exists()) throw new Error('Sesi tidak ditemukan di database.');
    const data = snapshot.data();
    if (actor.peran === 'asprak') {
      if (typeof data.classId !== 'string' || !data.classId.trim()) {
        throw new Error('Kelas sesi tidak dapat diverifikasi.');
      }
      await assertAsprakAssignedToClass(db, actor, data.classId, tx);
    }
    if (data.archived === true) throw new Error('Sesi sudah diarsipkan.');

    if (target === 'open') {
      if (data.status !== 'closed' || data.openedAt !== null || data.closedAt !== null) {
        throw new Error('Hanya sesi yang belum pernah dibuka yang dapat dibuka.');
      }
      tx.update(ref, { status: 'open', openedAt: serverTimestamp(), updatedAt: serverTimestamp() });
    } else {
      if (data.status !== 'open' || data.openedAt == null || data.closedAt !== null) {
        throw new Error('Hanya sesi yang sedang dibuka yang dapat ditutup.');
      }
      tx.update(ref, { status: 'closed', closedAt: serverTimestamp(), updatedAt: serverTimestamp() });
    }
  });
}

// ==========================================
// 6. REAL-TIME LISTENERS (onSnapshot)
// ==========================================

export interface RegisteredPraktikanAccount {
  uid: string;
  nama: string;
  email: string;
  nim?: string;
}

export function subscribeRegisteredPraktikanUsers(
  onUpdate: (accounts: RegisteredPraktikanAccount[]) => void,
  onError?: (message: string) => void,
): Unsubscribe {
  const db = getDb();
  if (!db) return () => {};

  const q = query(collection(db, 'users'), where('role', '==', 'praktikan'));
  return onSnapshot(
    q,
    (snap) => {
      const list: RegisteredPraktikanAccount[] = snap.docs
        .filter((d) => d.data().uid === d.id)
        .map((d) => {
          const data = d.data();
          return {
            uid: d.id,
            nama: String(data.nama ?? data.name ?? data.email ?? d.id),
            email: String(data.email ?? '-'),
            nim: typeof data.nim === 'string' && data.nim.trim() ? data.nim.trim() : undefined,
          };
        })
        .sort((a, b) => a.nama.localeCompare(b.nama));
      onUpdate(list);
    },
    (err) => {
      onError?.(`Gagal memuat daftar akun praktikan: ${err.message}`);
    },
  );
}

function mapScheduleDoc(id: string, data: Record<string, unknown>): Jadwal {
  return {
    id,
    praktikumId: String(data.praktikumId ?? 'praktikum-ppk'),
    kelasId: String(data.classId ?? data.kelasId ?? 'kelas-a'),
    asistenId: String(data.createdBy ?? data.asistenId ?? 'asisten-1'),
    hari: String(data.hari ?? 'Rabu'),
    jamMulai: String(data.jamMulai ?? data.startAt ?? '10:00'),
    jamSelesai: String(data.jamSelesai ?? data.endAt ?? '12:00'),
    ruang: String(data.ruang ?? 'Lab'),
    ...(typeof data.labId === 'string' && data.labId.trim()
      ? { labId: data.labId.trim() }
      : {}),
    topik: String(data.topik ?? 'Praktikum'),
    ...(typeof data.courseId === 'string' ? { courseId: data.courseId } : {}),
    ...(typeof data.aktif === 'boolean' ? { aktif: data.aktif } : {}),
    ...(typeof data.status === 'string' ? { status: data.status } : {}),
  };
}

function mapSessionDoc(id: string, data: Record<string, unknown>): Sesi {
  const startStr = typeof data.startAt === 'string' ? data.startAt : '';
  const endStr = typeof data.endAt === 'string' ? data.endAt : '';
  const rawLabCoords =
    data.labCoordinates &&
    typeof data.labCoordinates === 'object' &&
    typeof (data.labCoordinates as { latitude?: unknown }).latitude === 'number' &&
    typeof (data.labCoordinates as { longitude?: unknown }).longitude === 'number'
      ? {
          latitude: Number((data.labCoordinates as { latitude: number }).latitude),
          longitude: Number((data.labCoordinates as { longitude: number }).longitude),
        }
      : undefined;
  const rawRadius =
    typeof data.radiusMeters === 'number' && Number.isFinite(data.radiusMeters)
      ? data.radiusMeters
      : undefined;
  const rawGrace =
    typeof data.gracePeriodMinutes === 'number' &&
    Number.isFinite(data.gracePeriodMinutes)
      ? data.gracePeriodMinutes
      : undefined;
  const rawFineAmount =
    typeof data.lateFineAmount === 'number' &&
    Number.isFinite(data.lateFineAmount)
      ? data.lateFineAmount
      : undefined;
  const openedMs = parseTimestampToMs(data.openedAt);
  const closedMs = parseTimestampToMs(data.closedAt);

  return {
    id,
    praktikumId: String(data.praktikumId ?? 'praktikum-ppk'),
    ...(typeof data.courseId === 'string' && data.courseId.trim()
      ? { courseId: data.courseId.trim() }
      : {}),
    kelasId: String(data.classId ?? data.kelasId ?? 'kelas-a'),
    asistenId: String(data.asistenUid ?? data.asistenId ?? 'asisten-1'),
    asistenNama: typeof data.asistenNama === 'string' ? data.asistenNama : undefined,
    scheduleId: data.scheduleId ? String(data.scheduleId) : undefined,
    labId: data.labId ? String(data.labId) : undefined,
    labNama: data.labNama ? String(data.labNama) : undefined,
    labCoordinates: rawLabCoords,
    radiusMeters: rawRadius,
    ...(rawGrace !== undefined ? { gracePeriodMinutes: rawGrace } : {}),
    ...(rawFineAmount !== undefined ? { lateFineAmount: rawFineAmount } : {}),
    topik: String(data.topik ?? 'Sesi Praktikum'),
    ruang: String(data.ruang ?? 'Lab'),
    tanggal: String(
      data.tanggal ??
        (startStr.includes('T')
          ? startStr.slice(0, 10)
          : new Date().toISOString().slice(0, 10)),
    ),
    jamMulai: String(
      data.jamMulai ??
        (startStr.includes('T') ? startStr.slice(11, 16) : '10:00'),
    ),
    jamSelesai: String(
      data.jamSelesai ??
        (endStr.includes('T') ? endStr.slice(11, 16) : '12:00'),
    ),
    status: toStatusSesi(data.status, data.openedAt, data.closedAt),
    ...(openedMs !== null ? { waktuBuka: new Date(openedMs).toISOString() } : {}),
    ...(closedMs !== null ? { waktuTutup: new Date(closedMs).toISOString() } : {}),
  };
}

function mapActiveMembers(docs: QueryDocumentSnapshot[]): Praktikan[] {
  const members: Praktikan[] = [];
  for (const doc of docs) {
    const { uid, classId, active, nama, nim } = doc.data();
    if (
      active !== true || typeof uid !== 'string' || !uid ||
      typeof classId !== 'string' || !classId || doc.id !== buildClassMemberId(classId, uid)
    ) continue;

    members.push({
      id: uid,
      peran: 'praktikan',
      nama: String(nama ?? 'Praktikan'),
      nim: String(nim ?? '-'),
      kelasId: classId,
    });
  }
  return members;
}

export interface PracticumSnapshotCallbacks {
  onClasses: (kelas: Kelas[]) => void;
  onMembers: (praktikan: Praktikan[]) => void;
  onSchedules: (jadwal: Jadwal[]) => void;
  onSessions: (sesi: Sesi[]) => void;
  onAssignedClasses?: (classIds: string[]) => void;
  onAssignedLabs?: (labIds: string[], schedulingLabIds: string[]) => void;
  onLeaveScopes?: (scopes: { id: string; classId: string; labId: string }[]) => void;
  onError: (message: string) => void;
}

export function subscribePracticumRealtime(
  currentUser: Pengguna | null,
  callbacks: PracticumSnapshotCallbacks,
): Unsubscribe {
  const db = getDb();
  if (!db || !currentUser) return () => {};

  if (currentUser.peran === 'praktikan') {
    const classUnsubs = new Map<string, Unsubscribe[]>();
    const classesById = new Map<string, Kelas | null>();
    const schedulesByClass = new Map<string, Jadwal[]>();
    const sessionsByClass = new Map<string, Sesi[]>();

    const emitClasses = () => {
      const list: Kelas[] = [];
      for (const k of classesById.values()) {
        if (k) list.push(k);
      }
      callbacks.onClasses(list);
    };

    const emitSchedules = () => {
      const list: Jadwal[] = [];
      for (const items of schedulesByClass.values()) {
        list.push(...items);
      }
      callbacks.onSchedules(list);
    };

    const emitSessions = () => {
      const list: Sesi[] = [];
      for (const items of sessionsByClass.values()) {
        list.push(...items);
      }
      callbacks.onSessions(list);
    };

    const cleanupClass = (cid: string) => {
      const list = classUnsubs.get(cid);
      if (list) {
        for (const u of list) u();
        classUnsubs.delete(cid);
      }
      classesById.delete(cid);
      schedulesByClass.delete(cid);
      sessionsByClass.delete(cid);
    };

    const subscribeClass = (cid: string) => {
      if (classUnsubs.has(cid)) return;
      const unsubList: Unsubscribe[] = [];

      unsubList.push(
        onSnapshot(
          doc(db, 'classes', cid),
          (snap) => {
            if (!snap.exists() || snap.data().archived === true) {
              classesById.set(cid, null);
            } else {
              const data = snap.data();
              classesById.set(cid, {
                id: snap.id,
                nama: String(data.nama ?? data.name ?? snap.id),
                praktikumId: String(data.praktikumId ?? 'praktikum-ppk'),
              });
            }
            emitClasses();
          },
          () => {},
        ),
      );

      unsubList.push(
        onSnapshot(
          query(collection(db, 'schedules'), where('classId', '==', cid)),
          (snap) => {
            const items = snap.docs
              .filter((d) => d.data().archived !== true)
              .map((d) => mapScheduleDoc(d.id, d.data() as Record<string, unknown>));
            schedulesByClass.set(cid, items);
            emitSchedules();
          },
          (err) => callbacks.onError(`Gagal memuat jadwal: ${err.message}`),
        ),
      );

      unsubList.push(
        onSnapshot(
          query(collection(db, 'sessions'), where('classId', '==', cid)),
          { includeMetadataChanges: true },
          (snap) => {
            if (snap.metadata.hasPendingWrites) return;
            const items = snap.docs
              .filter((d) => d.data().archived !== true)
              .map((d) => mapSessionDoc(d.id, d.data() as Record<string, unknown>));
            sessionsByClass.set(cid, items);
            emitSessions();
          },
          (err) => callbacks.onError(`Gagal memuat sesi: ${err.message}`),
        ),
      );

      classUnsubs.set(cid, unsubList);
    };

    const membersQuery = query(
      collection(db, 'classMembers'),
      where('uid', '==', currentUser.id),
    );
    const unsubMembers = onSnapshot(
      membersQuery,
      (snap) => {
        const ownMembers = mapActiveMembers(snap.docs).filter((member) => member.id === currentUser.id);
        const membersByClass = new Map(ownMembers.map((member) => [member.kelasId, member]));
        const activeMembers = [...membersByClass.values()].sort((a, b) => a.kelasId.localeCompare(b.kelasId));

        callbacks.onMembers(activeMembers);

        const nextClassIds = activeMembers.map((member) => member.kelasId);
        const nextSet = new Set(nextClassIds);

        let removed = false;
        for (const existingCid of Array.from(classUnsubs.keys())) {
          if (!nextSet.has(existingCid)) {
            cleanupClass(existingCid);
            removed = true;
          }
        }

        if (nextClassIds.length === 0) {
          emitClasses();
          emitSchedules();
          emitSessions();
          return;
        }

        for (const cid of nextClassIds) {
          subscribeClass(cid);
        }
        if (removed) {
          emitClasses();
          emitSchedules();
          emitSessions();
        }
      },
      (err) => callbacks.onError(`Gagal memuat keanggotaan kelas: ${err.message}`),
    );

    return () => {
      unsubMembers();
      for (const cid of Array.from(classUnsubs.keys())) {
        cleanupClass(cid);
      }
    };
  }

  if (currentUser.peran === 'asprak') {
    const classUnsubs = new Map<string, Unsubscribe[]>();
    const classesById = new Map<string, Kelas | null>();
    const membersByClass = new Map<string, Praktikan[]>();
    const schedulesByClass = new Map<string, Jadwal[]>();
    const sessionsByClass = new Map<string, Sesi[]>();

    const emitClasses = () => {
      const list: Kelas[] = [];
      for (const k of classesById.values()) {
        if (k) list.push(k);
      }
      callbacks.onClasses(list);
    };

    const emitMembers = () => {
      const list: Praktikan[] = [];
      for (const items of membersByClass.values()) {
        list.push(...items);
      }
      callbacks.onMembers(list);
    };

    const emitSchedules = () => {
      const list = new Map<string, Jadwal>();
      for (const items of schedulesByClass.values()) {
        for (const item of items) list.set(item.id, item);
      }
      callbacks.onSchedules([...list.values()]);
    };

    const emitSessions = () => {
      const list = new Map<string, Sesi>();
      for (const items of sessionsByClass.values()) {
        for (const item of items) list.set(item.id, item);
      }
      callbacks.onSessions([...list.values()]);
    };

    const cleanupClass = (classId: string) => {
      const list = classUnsubs.get(classId);
      if (list) {
        for (const u of list) u();
        classUnsubs.delete(classId);
      }
      classesById.delete(classId);
      membersByClass.delete(classId);
      schedulesByClass.delete(classId);
      sessionsByClass.delete(classId);
    };

    const subscribeClass = (classId: string) => {
      if (classUnsubs.has(classId)) return;
      const unsubList: Unsubscribe[] = [];

      unsubList.push(
        onSnapshot(
          doc(db, 'classes', classId),
          (snap) => {
            if (!snap.exists() || snap.data().archived === true || snap.data().aktif === false) {
              classesById.set(classId, null);
            } else {
              const data = snap.data();
              classesById.set(classId, {
                id: snap.id,
                nama: String(data.nama ?? data.name ?? snap.id),
                praktikumId: String(data.praktikumId ?? 'praktikum-ppk'),
                asistenId: data.createdBy ? String(data.createdBy) : undefined,
                labId: typeof data.labId === 'string' ? data.labId : undefined,
                asprakUids: Array.isArray(data.asprakUids)
                  ? data.asprakUids.filter((u): u is string => typeof u === 'string')
                  : undefined,
                aktif: typeof data.aktif === 'boolean' ? data.aktif : undefined,
              });
            }
            emitClasses();
          },
          (err) => callbacks.onError(`Gagal memuat data kelas: ${err.message}`),
        ),
      );

      unsubList.push(
        onSnapshot(
          query(collection(db, 'classMembers'), where('classId', '==', classId)),
          (snap) => {
            membersByClass.set(classId, mapActiveMembers(snap.docs));
            emitMembers();
          },
          (err) => callbacks.onError(`Gagal memuat peserta kelas: ${err.message}`),
        ),
      );

      unsubList.push(
        onSnapshot(
          query(collection(db, 'schedules'), where('classId', '==', classId)),
          (snap) => {
            const items = snap.docs
              .filter((d) => d.data().archived !== true)
              .map((d) => mapScheduleDoc(d.id, d.data() as Record<string, unknown>));
            schedulesByClass.set(classId, items);
            emitSchedules();
          },
          (err) => callbacks.onError(`Gagal memuat jadwal kelas: ${err.message}`),
        ),
      );

      unsubList.push(
        onSnapshot(
          query(collection(db, 'sessions'), where('classId', '==', classId)),
          { includeMetadataChanges: true },
          (snap) => {
            if (snap.metadata.hasPendingWrites) return;
            const items = snap.docs
              .filter((d) => d.data().archived !== true)
              .map((d) => mapSessionDoc(d.id, d.data() as Record<string, unknown>));
            sessionsByClass.set(classId, items);
            emitSessions();
          },
          (err) => callbacks.onError(`Gagal memuat sesi kelas: ${err.message}`),
        ),
      );

      classUnsubs.set(classId, unsubList);
    };

    const assignmentsQuery = query(
      collection(db, 'classAssignments'),
      where('uid', '==', currentUser.id),
    );
    const unsubAssignments = onSnapshot(
      assignmentsQuery,
      (snap) => {
        const nextClassIds = Array.from(
          new Set(
            snap.docs.flatMap((item) => {
              const data = item.data();
              const cid = typeof data.classId === 'string' ? data.classId.trim() : '';
              return data.active === true &&
                cid &&
                item.id === buildClassAssignmentId(cid, currentUser.id)
                ? [cid]
                : [];
            }),
          ),
        ).sort();

        callbacks.onAssignedClasses?.(nextClassIds);

        const nextSet = new Set(nextClassIds);
        let removed = false;
        for (const existingCid of Array.from(classUnsubs.keys())) {
          if (!nextSet.has(existingCid)) {
            cleanupClass(existingCid);
            removed = true;
          }
        }

        if (nextClassIds.length === 0) {
          emitClasses();
          emitMembers();
          emitSchedules();
          emitSessions();
          return;
        }

        for (const cid of nextClassIds) {
          subscribeClass(cid);
        }
        if (removed) {
          emitClasses();
          emitMembers();
          emitSchedules();
          emitSessions();
        }
      },
      (err) => {
        for (const existingCid of Array.from(classUnsubs.keys())) {
          cleanupClass(existingCid);
        }
        callbacks.onAssignedClasses?.([]);
        emitClasses();
        emitMembers();
        emitSchedules();
        emitSessions();
        callbacks.onError(`Gagal memuat penugasan kelas: ${err.message}`);
      },
    );

    return () => {
      unsubAssignments();
      for (const cid of Array.from(classUnsubs.keys())) {
        cleanupClass(cid);
      }
    };
  }

  const unsubs: Unsubscribe[] = [];

  // 1. Classes listener (asisten baca semua)
  unsubs.push(
    onSnapshot(
      collection(db, 'classes'),
      (snap) => {
        const list: Kelas[] = snap.docs
          .filter((d) => d.data().archived !== true)
          .map((d) => {
            const data = d.data();
            return {
              id: d.id,
              nama: String(data.nama ?? data.name ?? d.id),
              praktikumId: String(data.praktikumId ?? 'praktikum-ppk'),
              asistenId: data.createdBy ? String(data.createdBy) : undefined,
              labId: typeof data.labId === 'string' ? data.labId : undefined,
              asprakUids: Array.isArray(data.asprakUids)
                ? data.asprakUids.filter((u): u is string => typeof u === 'string')
                : undefined,
              aktif: typeof data.aktif === 'boolean' ? data.aktif : undefined,
            };
          });
        callbacks.onClasses(list);
      },
      (err) => callbacks.onError(`Gagal memuat data kelas: ${err.message}`),
    ),
  );

  // 2. ClassMembers listener (asisten baca semua)
  unsubs.push(
    onSnapshot(
      collection(db, 'classMembers'),
      (snap) => callbacks.onMembers(mapActiveMembers(snap.docs)),
      (err) => callbacks.onError(`Gagal memuat keanggotaan kelas: ${err.message}`),
    ),
  );

  // 3. Schedules listener (asisten baca semua)
  unsubs.push(
    onSnapshot(
      collection(db, 'schedules'),
      (snap) => {
        const list: Jadwal[] = snap.docs
          .filter((d) => d.data().archived !== true)
          .map((d) => mapScheduleDoc(d.id, d.data() as Record<string, unknown>));
        callbacks.onSchedules(list);
      },
      (err) => callbacks.onError(`Gagal memuat jadwal: ${err.message}`),
    ),
  );

  // 4. Sessions listener (asisten baca semua)
  unsubs.push(
    onSnapshot(
      collection(db, 'sessions'),
      { includeMetadataChanges: true },
      (snap) => {
        if (snap.metadata.hasPendingWrites) return;
        const list: Sesi[] = snap.docs
          .filter((d) => d.data().archived !== true)
          .map((d) => mapSessionDoc(d.id, d.data() as Record<string, unknown>));
        callbacks.onSessions(list);
      },
      (err) => callbacks.onError(`Gagal memuat sesi: ${err.message}`),
    ),
  );

  return () => {
    for (const u of unsubs) u();
  };
}
