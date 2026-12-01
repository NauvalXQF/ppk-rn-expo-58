import {
  collection,
  doc,
  onSnapshot,
  type Unsubscribe,
} from 'firebase/firestore';

import {
  buildFineId,
  evaluateAttendanceLateness,
} from '@/services/fines/fineCalculationService';
import {
  evaluateGeofence,
  isValidCoordinate,
  resolveSessionLabTarget,
} from '@/services/location/geofenceService';
import { getDb } from '@/services/practicumService';
import { isPraktikanInClass } from '@/store/selectors';
import { evaluateSessionScheduleWindow } from '@/utils/date';
import { requestPracticumApi } from '@/services/practicumApi';
import type {
  GeoAttendancePayload,
  LabGeofenceTarget,
} from '@/types/geoAttendance';
import { isStaffUser, type Pengguna, type Presensi, type Sesi } from '@/types/models';

export interface SubmitAttendanceInput {
  sesiId: string;
  praktikanId: string;
  catatan?: string;
  waktuPresensi?: string;
  localSesi?: Sesi | null;
  alreadyAttendedLocally?: boolean;
  geo?: GeoAttendancePayload;
  labTarget?: LabGeofenceTarget;
}

export async function submitAttendanceToFirestore(
  actor: Pengguna | null,
  input: SubmitAttendanceInput,
): Promise<Presensi> {
  if (!actor || actor.peran !== 'praktikan') {
    throw new Error('Akses ditolak: Hanya praktikan yang dapat melakukan presensi.');
  }
  if (actor.id !== input.praktikanId) {
    throw new Error('Identitas praktikan tidak sesuai dengan akun yang sedang login.');
  }
  const sesiId = input.sesiId.trim();
  if (!sesiId) {
    throw new Error('ID sesi tidak valid.');
  }

  const trimmedCatatan = input.catatan?.trim() || undefined;
  if (trimmedCatatan && trimmedCatatan.length > 120) {
    throw new Error('Catatan maksimal 120 karakter.');
  }

  if (!input.geo) {
    throw new Error(
      'Verifikasi lokasi GPS wajib dilakukan sebelum mengirim presensi.',
    );
  }
  if (input.geo.isMocked) {
    throw new Error(
      'Presensi ditolak: Lokasi palsu (Fake GPS / Mock Location) terdeteksi. Matikan lokasi palsu lalu coba lagi.',
    );
  }
  if (
    !isValidCoordinate({
      latitude: input.geo.latitude,
      longitude: input.geo.longitude,
    })
  ) {
    throw new Error('Koordinat GPS presensi tidak valid.');
  }

  if (getDb()) {
    const { latitude, longitude, accuracy } = input.geo;
    const saved = await requestPracticumApi<Presensi>(actor.id, 'attendance', {
      sessionId: sesiId, latitude, longitude, accuracy: accuracy ?? 0, catatan: trimmedCatatan,
    });
    if (saved.sesiId !== sesiId || saved.praktikanId !== actor.id || saved.geofenceStatus !== 'in_radius') {
      throw new Error('Respons presensi tidak sesuai dengan akun atau sesi.');
    }
    return saved;
  }

  const waktuPresensi = input.waktuPresensi ?? new Date().toISOString();
  const presensiDate = new Date(waktuPresensi);
  const deterministicFineId = buildFineId(sesiId, actor.id);

  // Validasi lokal cepat sebelum transaksi Firestore
  if (input.localSesi) {
    if (input.localSesi.status !== 'dibuka') {
      throw new Error('Presensi ditolak: Sesi belum dibuka atau sudah ditutup.');
    }
    if (!isPraktikanInClass(actor, input.localSesi.kelasId)) {
      throw new Error('Presensi ditolak: Sesi ini bukan untuk kelas Anda.');
    }
    const scheduleCheck = evaluateSessionScheduleWindow(input.localSesi, presensiDate);
    if (!scheduleCheck.isWithinSchedule) {
      throw new Error(
        scheduleCheck.message ?? 'Presensi ditolak: Di luar jadwal sesi yang ditentukan.',
      );
    }
  }
  if (input.alreadyAttendedLocally) {
    throw new Error('Presensi ganda ditolak: Anda sudah tercatat hadir pada sesi ini.');
  }

  const fallbackTarget = input.labTarget ?? resolveSessionLabTarget(input.localSesi);
  const localVerification = evaluateGeofence(
    {
      latitude: input.geo.latitude,
      longitude: input.geo.longitude,
      accuracy: input.geo.accuracy,
    },
    fallbackTarget,
  );
  if (!localVerification.isWithinRadius) {
    throw new Error(localVerification.message);
  }

  const normalizedAccuracy =
    typeof input.geo.accuracy === 'number' && Number.isFinite(input.geo.accuracy)
      ? input.geo.accuracy
      : 0;

  const evaluation = evaluateAttendanceLateness({ session: input.localSesi ?? {}, recordedAt: presensiDate });

  return {
    id: `pres-${sesiId}-${actor.id}`,
    sesiId,
    praktikanId: actor.id,
    waktuPresensi,
    catatan: trimmedCatatan,
    latitude: input.geo.latitude,
    longitude: input.geo.longitude,
    accuracy: normalizedAccuracy,
    distanceMeters: localVerification.distanceMeters,
    geofenceStatus: 'in_radius',
    lateStatus: evaluation.lateStatus,
    lateMinutes: evaluation.lateMinutes,
    graceDeadlineAt: evaluation.graceDeadlineAt,
    fineId: evaluation.shouldCreateFine ? deterministicFineId : null,
  };
}

function parseTimestampToIso(rawRecordedAt: unknown, fallbackIso?: unknown): string {
  if (
    rawRecordedAt &&
    typeof rawRecordedAt === 'object' &&
    'toDate' in rawRecordedAt &&
    typeof (rawRecordedAt as { toDate: () => Date }).toDate === 'function'
  ) {
    return (rawRecordedAt as { toDate: () => Date }).toDate().toISOString();
  }
  if (typeof fallbackIso === 'string' && fallbackIso.length > 0) {
    return fallbackIso;
  }
  return new Date().toISOString();
}

function mapAttendanceDoc(
  sesiId: string,
  docId: string,
  data: Record<string, unknown>,
): Presensi {
  const uid = String(data.uid ?? data.praktikanId ?? docId);
  return {
    id: `pres-${sesiId}-${uid}`,
    sesiId,
    praktikanId: uid,
    waktuPresensi: parseTimestampToIso(data.recordedAt, data.waktuPresensi),
    catatan: data.catatan ? String(data.catatan) : undefined,
    latitude: typeof data.latitude === 'number' ? data.latitude : undefined,
    longitude: typeof data.longitude === 'number' ? data.longitude : undefined,
    accuracy: typeof data.accuracy === 'number' ? data.accuracy : undefined,
    distanceMeters:
      typeof data.distanceMeters === 'number' ? data.distanceMeters : undefined,
    geofenceStatus:
      data.geofenceStatus === 'in_radius' ? 'in_radius' : undefined,
    lateStatus:
      data.lateStatus === 'on_time' || data.lateStatus === 'late'
        ? data.lateStatus
        : undefined,
    lateMinutes:
      typeof data.lateMinutes === 'number' && Number.isFinite(data.lateMinutes)
        ? data.lateMinutes
        : undefined,
    graceDeadlineAt:
      typeof data.graceDeadlineAt === 'string' && data.graceDeadlineAt.length > 0
        ? data.graceDeadlineAt
        : undefined,
    fineId:
      typeof data.fineId === 'string'
        ? data.fineId
        : data.fineId === null
          ? null
          : undefined,
  };
}

export function subscribeAttendancesRealtime(
  currentUser: Pengguna | null,
  sessionIds: string[],
  onUpdate: (presensi: Presensi[]) => void,
  onError: (message: string) => void,
): Unsubscribe {
  const db = getDb();
  if (!db || !currentUser || sessionIds.length === 0) return () => {};

  const bySession = new Map<string, Presensi[]>();
  const unsubs: Unsubscribe[] = [];

  const emitAll = () => {
    const all: Presensi[] = [];
    for (const list of bySession.values()) {
      all.push(...list);
    }
    onUpdate(all);
  };

  for (const sesiId of sessionIds) {
    if (isStaffUser(currentUser)) {
      const colRef = collection(db, 'sessions', sesiId, 'attendances');
      unsubs.push(
        onSnapshot(
          colRef,
          (snap) => {
            const items = snap.docs.map((d) =>
              mapAttendanceDoc(sesiId, d.id, d.data() as Record<string, unknown>),
            );
            bySession.set(sesiId, items);
            emitAll();
          },
          (err) => {
            onError(`Gagal memuat rekap presensi sesi ${sesiId}: ${err.message}`);
          },
        ),
      );
    } else {
      const ownDocRef = doc(
        db,
        'sessions',
        sesiId,
        'attendances',
        currentUser.id,
      );
      unsubs.push(
        onSnapshot(
          ownDocRef,
          (snap) => {
            if (!snap.exists()) {
              bySession.set(sesiId, []);
            } else {
              bySession.set(sesiId, [
                mapAttendanceDoc(
                  sesiId,
                  snap.id,
                  snap.data() as Record<string, unknown>,
                ),
              ]);
            }
            emitAll();
          },
          (err) => {
            onError(`Gagal memuat status presensi sesi ${sesiId}: ${err.message}`);
          },
        ),
      );
    }
  }

  return () => {
    for (const u of unsubs) u();
  };
}
