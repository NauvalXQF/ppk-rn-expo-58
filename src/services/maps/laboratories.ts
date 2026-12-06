import type { Laboratory, LaboratoryInput } from '@/types/laboratory';

export const DEFAULT_LAB_RADIUS = 30;
export const DEFAULT_GRACE_PERIOD_MINUTES = 15;
export const DEFAULT_LATE_FINE_AMOUNT = 10000;

export interface LaboratoryCourse {
  id: string;
  kode: string;
  nama: string;
  aktif: boolean;
}

export interface CourseInput {
  id?: string;
  kode: string;
  nama: string;
  aktif?: boolean;
  defaultGracePeriodMinutes?: number;
  defaultLateFineAmount?: number;
}

export function normalizeCourseSlug(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function buildCourseId(nama: string, kode: string): string {
  const withoutPrefix = nama.trim().replace(/^praktikum\s+/i, '');
  const slug = normalizeCourseSlug(withoutPrefix) || normalizeCourseSlug(kode);
  if (!slug) return '';
  return slug.startsWith('praktikum-') ? slug : `praktikum-${slug}`;
}

export function validateCourseInput(input: CourseInput): string | null {
  const kode = input.kode.trim();
  const nama = input.nama.trim();
  if (!kode || !nama) {
    return 'Isi kode dan nama mata kuliah.';
  }
  if (input.id !== undefined) {
    const trimmedId = input.id.trim();
    if (!isCourseId(trimmedId)) {
      return 'ID mata kuliah tidak valid.';
    }
  } else if (!buildCourseId(nama, kode)) {
    return 'Kode atau nama mata kuliah harus mengandung huruf atau angka.';
  }
  if (
    input.defaultGracePeriodMinutes !== undefined
    && !validGracePeriod(input.defaultGracePeriodMinutes)
  ) {
    return 'Batas toleransi keterlambatan harus antara 0 dan 120 menit.';
  }
  if (
    input.defaultLateFineAmount !== undefined
    && !validLateFineAmount(input.defaultLateFineAmount)
  ) {
    return 'Nominal denda tidak boleh bernilai negatif.';
  }
  return null;
}

export function isCourseId(value: string): boolean {
  return value.trim() === value && value.length > 0 && value.length <= 512
    && !value.includes('/') && value !== '.' && value !== '..' && !/^__.*__$/.test(value);
}

export function readLaboratoryCourse(id: string, data: unknown): LaboratoryCourse | undefined {
  if (!isCourseId(id) || !data || typeof data !== 'object') return;
  const { kode, nama, aktif } = data as Partial<LaboratoryCourse>;
  if (typeof kode !== 'string' || !kode.trim() || typeof nama !== 'string' || !nama.trim()
    || typeof aktif !== 'boolean') return;
  return { id, kode: kode.trim(), nama: nama.trim(), aktif };
}

function inRange(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}

export function validCoordinates(latitude: number, longitude: number): boolean {
  return inRange(latitude, -90, 90) && inRange(longitude, -180, 180);
}

export function validRadius(radiusMeters: number): boolean {
  return inRange(radiusMeters, 10, 500);
}

export function validGracePeriod(gracePeriodMinutes: number): boolean {
  return inRange(gracePeriodMinutes, 0, 120);
}

export function validLateFineAmount(lateFineAmount: number): boolean {
  return typeof lateFineAmount === 'number' && Number.isFinite(lateFineAmount) && lateFineAmount >= 0;
}

export function validateLaboratory(input: LaboratoryInput): string | null {
  if (!input.nama.trim() || !input.kode.trim() || !input.gedung.trim()) {
    return 'Isi nama, kode, dan gedung laboratorium.';
  }
  if (!validCoordinates(input.latitude, input.longitude)) {
    return 'Latitude harus antara -90 dan 90, longitude antara -180 dan 180.';
  }
  if (!validRadius(input.radiusMeters)) {
    return 'Radius harus antara 10 dan 500 meter.';
  }
  if (!Number.isSafeInteger(input.kapasitas) || input.kapasitas < 1) {
    return 'Kapasitas harus berupa bilangan bulat positif.';
  }
  if (input.gracePeriodMinutes !== undefined && !validGracePeriod(input.gracePeriodMinutes)) {
    return 'Batas toleransi keterlambatan harus antara 0 dan 120 menit.';
  }
  if (input.lateFineAmount !== undefined && !validLateFineAmount(input.lateFineAmount)) {
    return 'Nominal denda tidak boleh bernilai negatif.';
  }
  return null;
}

export function readLaboratory(id: string, data: unknown): Laboratory | null {
  if (!data || typeof data !== 'object') return null;
  const {
    id: documentId, nama, kode, gedung, latitude, longitude, radiusMeters, kapasitas, aktif,
    gracePeriodMinutes, lateFineAmount, courseId, courseNama, asprakUids,
  } = data as Record<string, unknown>;
  if (!id || documentId !== id || typeof aktif !== 'boolean' ||
    typeof nama !== 'string' || typeof kode !== 'string' || typeof gedung !== 'string' ||
    typeof latitude !== 'number' || typeof longitude !== 'number' ||
    typeof radiusMeters !== 'number' || typeof kapasitas !== 'number') {
    return null;
  }
  const laboratory: Laboratory = {
    id, nama, kode, gedung, latitude, longitude, radiusMeters, kapasitas, aktif,
    ...(typeof gracePeriodMinutes === 'number' ? { gracePeriodMinutes } : {}),
    ...(typeof lateFineAmount === 'number' ? { lateFineAmount } : {}),
    ...(typeof courseId === 'string' ? { courseId } : {}),
    ...(typeof courseNama === 'string' ? { courseNama } : {}),
    ...(Array.isArray(asprakUids) ? { asprakUids } : {}),
  };
  return validateLaboratory(laboratory) ? null : laboratory;
}

export function resolveScheduleRoom(
  schedule: { labId?: string; ruang: string; archived?: boolean },
  laboratories: readonly Pick<Laboratory, 'id' | 'nama' | 'aktif'>[],
): string {
  return (!schedule.archived && schedule.labId
    ? laboratories.find((lab) => lab.id === schedule.labId && lab.aktif)?.nama
    : undefined) ?? schedule.ruang;
}

export function activeLaboratories(laboratories: readonly Laboratory[], courseId?: string): Laboratory[] {
  return laboratories.filter((laboratory) => laboratory.aktif && (courseId === undefined || laboratory.courseId === courseId));
}

export function selectLaboratories(
  documentCount: number,
  laboratories: readonly Laboratory[],
  developmentFallback: readonly Laboratory[],
): readonly Laboratory[] {
  return documentCount > 0 ? laboratories : developmentFallback;
}
