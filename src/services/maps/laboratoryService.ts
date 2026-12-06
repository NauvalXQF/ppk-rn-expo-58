import {
  collection,
  doc,
  getDocFromServer,
  getDocsFromServer,
  onSnapshot,
  query,
  runTransaction,
  serverTimestamp,
  updateDoc,
  where,
  writeBatch,
  type Firestore,
} from 'firebase/firestore';
import { getFirebaseDb } from '@/config/firebase';
import type { ProfilPengguna } from '@/services/authService';
import type { Laboratory, LaboratoryInput } from '@/types/laboratory';
import {
  DEFAULT_GRACE_PERIOD_MINUTES,
  DEFAULT_LATE_FINE_AMOUNT,
  buildCourseId,
  isCourseId,
  normalizeCourseSlug,
  readLaboratory,
  readLaboratoryCourse,
  validateCourseInput,
  validateLaboratory,
  type CourseInput,
  type LaboratoryCourse,
} from './laboratories';

export interface LaboratorySnapshot {
  laboratories: Laboratory[];
  documentCount: number;
  fromCache: boolean;
}

export function subscribeLaboratories(
  onChange: (data: LaboratorySnapshot) => void,
  onError: (error: Error) => void,
  labIds?: readonly string[],
) {
  const db = getFirebaseDb();
  if (labIds) {
    const snapshots = new Map<string, LaboratorySnapshot>();
    if (!labIds.length) onChange({ laboratories: [], documentCount: 0, fromCache: false });
    const stops = labIds.map((id) => onSnapshot(doc(db, 'laboratories', id), { includeMetadataChanges: true }, (snapshot) => {
      if (snapshot.metadata.hasPendingWrites || snapshot.metadata.fromCache) return;
      const data = snapshot.data();
      const lab = data && readLaboratory(id, data);
      snapshots.set(id, { laboratories: lab ? [lab] : [], documentCount: snapshot.exists() ? 1 : 0, fromCache: false });
      if (snapshots.size === labIds.length) {
        const accepted = [...snapshots.values()];
        onChange({
          laboratories: accepted.flatMap((item) => item.laboratories).sort((a, b) => a.nama.localeCompare(b.nama, 'id')),
          documentCount: accepted.reduce((sum, item) => sum + item.documentCount, 0), fromCache: false,
        });
      }
    }, onError));
    return () => stops.forEach((stop) => stop());
  }
  return onSnapshot(
    collection(db, 'laboratories'),
    { includeMetadataChanges: true },
    (snapshot) => {
      // Keep markers and selection on the last accepted values until Firestore settles the write.
      if (snapshot.metadata.hasPendingWrites) return;
      const laboratories = snapshot.docs.flatMap((item) => {
        const laboratory = readLaboratory(item.id, item.data());
        return laboratory ? [laboratory] : [];
      });
      laboratories.sort((first, second) => first.nama.localeCompare(second.nama, 'id'));
      onChange({ laboratories, documentCount: snapshot.size, fromCache: snapshot.metadata.fromCache });
    },
    onError,
  );
}

function requireAssistant(actor: ProfilPengguna | null): asserts actor is ProfilPengguna {
  if (!actor?.uid || actor.role !== 'aslab') {
    throw new Error('Hanya aslab yang dapat mengelola laboratorium.');
  }
}

type SyncStage = 'sessions-query' | 'sessions-commit';
type SyncError = { stage: SyncStage; code?: string; cause: unknown };
type SyncResult =
  | { status: 'SAVED'; laboratoryId: string; updatedSessions: number }
  | { status: 'SAVED_WITH_SYNC_ERROR'; laboratoryId: string; updatedSessions: number; error: SyncError };

export type LaboratorySaveResult = SyncResult | { status: 'FAILED'; cause: unknown };

function syncFailure(laboratoryId: string, updatedSessions: number, stage: SyncStage, cause: unknown): SyncResult {
  const code = (cause as { code?: unknown } | null)?.code;
  return {
    status: 'SAVED_WITH_SYNC_ERROR', laboratoryId, updatedSessions,
    error: { stage, code: typeof code === 'string' ? code : undefined, cause },
  };
}

async function syncLaboratoryMetadataToSessions(
  db: Firestore, laboratoryId: string, policyFields?: Pick<LaboratoryInput, 'gracePeriodMinutes' | 'lateFineAmount'>,
): Promise<SyncResult> {
  const labRef = doc(db, 'laboratories', laboratoryId);
  let candidates;
  try {
    const snapshot = await getDocsFromServer(query(collection(db, 'sessions'), where('labId', '==', laboratoryId)));
    candidates = snapshot.docs.filter((item) => {
      const data = item.data();
      return data.archived !== true && data.closedAt == null;
    });
  } catch (cause) {
    return syncFailure(laboratoryId, 0, 'sessions-query', cause);
  }

  // Each write can evaluate distinct class and schedule references, plus the lab and caller.
  const chunkSize = 8;
  let updatedSessions = 0;
  for (let start = 0; start < candidates.length; start += chunkSize) {
    const chunk = candidates.slice(start, start + chunkSize);
    try {
      updatedSessions += await runTransaction(db, async (tx) => {
        const [master, ...currentSessions] = await Promise.all([
          tx.get(labRef),
          ...chunk.map((session) => tx.get(session.ref)),
        ]);
        const metadata = readLaboratory(master.id, master.data());
        if (!metadata) throw new Error('Metadata laboratorium tidak tersedia atau tidak valid.');
        let changed = 0;
        for (const session of currentSessions) {
          const data = session.data();
          if (!data || data.labId !== laboratoryId || data.archived === true || data.closedAt != null) continue;
          const patch: Record<string, unknown> = {
            labNama: metadata.nama,
            ruang: metadata.nama,
            radiusMeters: metadata.radiusMeters,
          };
          if (data.openedAt == null) {
            if (metadata.gracePeriodMinutes !== undefined && (!policyFields || policyFields.gracePeriodMinutes !== undefined)) {
              patch.gracePeriodMinutes = metadata.gracePeriodMinutes;
            }
            if (metadata.lateFineAmount !== undefined && (!policyFields || policyFields.lateFineAmount !== undefined)) {
              patch.lateFineAmount = metadata.lateFineAmount;
            }
          }
          const { latitude, longitude } = metadata;
          if (Object.entries(patch).every(([key, value]) => data[key] === value)
            && data.labCoordinates?.latitude === latitude && data.labCoordinates?.longitude === longitude) continue;
          tx.update(session.ref, { ...patch, labCoordinates: { latitude, longitude }, updatedAt: serverTimestamp() });
          changed += 1;
        }
        return changed;
      });
    } catch (cause) {
      return syncFailure(laboratoryId, updatedSessions, 'sessions-commit', cause);
    }
  }
  return { status: 'SAVED', laboratoryId, updatedSessions };
}

export async function retryLaboratorySynchronization(
  actor: ProfilPengguna | null, laboratoryId: string,
): Promise<SyncResult> {
  requireAssistant(actor);
  return syncLaboratoryMetadataToSessions(getFirebaseDb(), laboratoryId);
}

export async function saveLaboratory(
  actor: ProfilPengguna | null,
  input: LaboratoryInput,
  laboratoryId?: string,
): Promise<LaboratorySaveResult> {
  try {
    return await writeLaboratory(actor, input, laboratoryId);
  } catch (cause) {
    return { status: 'FAILED', cause };
  }
}

async function writeLaboratory(
  actor: ProfilPengguna | null, input: LaboratoryInput, laboratoryId?: string,
): Promise<SyncResult> {
  requireAssistant(actor);
  const error = validateLaboratory(input);
  if (error) throw new Error(error);

  const { latitude, longitude, radiusMeters, kapasitas } = input;
  const trimmedNama = input.nama.trim();
  const fields: Record<string, unknown> = {
    nama: trimmedNama,
    kode: input.kode.trim(),
    gedung: input.gedung.trim(),
    latitude,
    longitude,
    radiusMeters,
    kapasitas,
    updatedAt: serverTimestamp(),
  };
  if (input.gracePeriodMinutes !== undefined) fields.gracePeriodMinutes = input.gracePeriodMinutes;
  if (input.lateFineAmount !== undefined) fields.lateFineAmount = input.lateFineAmount;
  fields.updatedBy = actor.uid;

  const db = getFirebaseDb();
  const labs = collection(db, 'laboratories');
  if (laboratoryId) {
    await updateDoc(doc(labs, laboratoryId), fields);
    return syncLaboratoryMetadataToSessions(db, laboratoryId, input);
  }
  const courseId = input.courseId;
  if (!courseId || !isCourseId(courseId)) {
    throw new Error('Pilih mata kuliah aktif di Kelola Lab untuk membuat laboratorium.');
  }
  const courseSnapshot = await getDocFromServer(doc(db, 'courses', courseId));
  const course = readLaboratoryCourse(courseId, courseSnapshot.data());
  if (!course?.aktif) {
    throw new Error('Mata kuliah belum tersedia atau nonaktif. Hubungi pengelola untuk memeriksa katalog.');
  }
  const reference = doc(labs);
  const audit = { createdAt: serverTimestamp(), updatedAt: serverTimestamp() };
  const batch = writeBatch(db);
  batch.set(reference, {
    ...fields,
    courseId,
    courseNama: course.nama,
    id: reference.id,
    aktif: true,
    createdBy: actor.uid,
    ...audit,
  });
  await batch.commit();
  return { status: 'SAVED', laboratoryId: reference.id, updatedSessions: 0 };
}

export async function saveCourseToFirestore(
  actor: ProfilPengguna | null,
  input: CourseInput,
): Promise<LaboratoryCourse> {
  if (!actor?.uid || actor.role !== 'aslab') {
    throw new Error('Hanya aslab yang dapat mengelola mata kuliah.');
  }
  const error = validateCourseInput(input);
  if (error) throw new Error(error);

  const kode = input.kode.trim();
  const nama = input.nama.trim();
  const aktif = input.aktif ?? true;
  const db = getFirebaseDb();
  const coursesRef = collection(db, 'courses');
  const existingSnapshot = await getDocsFromServer(coursesRef);
  const existingCourses = existingSnapshot.docs.flatMap((item) => {
    const parsed = readLaboratoryCourse(item.id, item.data());
    return parsed ? [parsed] : [];
  });

  const explicitId = input.id?.trim();
  if (explicitId) {
    const targetDoc = existingSnapshot.docs.find((item) => item.id === explicitId);
    if (!targetDoc) {
      throw new Error('Mata kuliah tidak ditemukan di Firestore.');
    }
    const duplicateKode = existingCourses.find(
      (c) => c.id !== explicitId && c.kode.trim().toLowerCase() === kode.toLowerCase(),
    );
    if (duplicateKode) {
      throw new Error(`Kode mata kuliah "${kode}" sudah digunakan oleh ${duplicateKode.nama}.`);
    }
    await updateDoc(doc(coursesRef, explicitId), {
      kode,
      nama,
      aktif,
      updatedBy: actor.uid,
      updatedAt: serverTimestamp(),
    });
    return { id: explicitId, kode, nama, aktif };
  }

  const duplicateKode = existingCourses.find(
    (c) => c.kode.trim().toLowerCase() === kode.toLowerCase(),
  );
  if (duplicateKode) {
    throw new Error(`Kode mata kuliah "${kode}" sudah terdaftar.`);
  }

  const baseId = buildCourseId(nama, kode);
  const existingIds = new Set(existingSnapshot.docs.map((item) => item.id));
  const kodeSlug = normalizeCourseSlug(kode);
  const courseId = existingIds.has(baseId) && kodeSlug
    ? `${baseId}-${kodeSlug}`
    : baseId;

  if (!isCourseId(courseId) || existingIds.has(courseId)) {
    throw new Error('ID mata kuliah sudah terdaftar.');
  }

  const courseRef = doc(coursesRef, courseId);
  await runTransaction(db, async (transaction) => {
    if ((await transaction.get(courseRef)).exists()) {
      throw new Error('ID mata kuliah sudah terdaftar.');
    }
    transaction.set(courseRef, {
      id: courseId,
      kode,
      nama,
      aktif,
      aslabUids: [],
      defaultGracePeriodMinutes: input.defaultGracePeriodMinutes ?? DEFAULT_GRACE_PERIOD_MINUTES,
      defaultLateFineAmount: input.defaultLateFineAmount ?? DEFAULT_LATE_FINE_AMOUNT,
      createdBy: actor.uid,
      updatedBy: actor.uid,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  });
  return { id: courseId, kode, nama, aktif };
}

export async function archiveLaboratory(actor: ProfilPengguna | null, laboratoryId: string) {
  requireAssistant(actor);
  const fields: Record<string, unknown> = {
    aktif: false,
    updatedAt: serverTimestamp(),
  };
  if (actor.role === 'aslab') fields.updatedBy = actor.uid;
  await updateDoc(doc(getFirebaseDb(), 'laboratories', laboratoryId), fields);
}
