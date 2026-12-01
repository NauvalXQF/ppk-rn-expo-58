import { getNgrokBypassHeaders, resolvePaymentApiOrigin } from '@/services/payments/paymentData';
import type { Jadwal, Kelas, Praktikan } from '@/types/models';

type SaveSchedule = {
  action: 'save'; id?: string; classId: string; labId?: string; hari: string;
  jamMulai: string; jamSelesai: string; topik: string;
};
type ArchiveSchedule = { action: 'archive'; id: string };
export type ScheduleCatalog = {
  classes: (Kelas & { courseName?: string })[];
  classIds?: string[];
  labIds: string[];
  schedulingLabIds: string[];
  legacySchedules: string[];
  legacySessions: string[];
  legacyScheduleLabs: Record<string, string>;
  legacySessionLabs: Record<string, string>;
  members: Praktikan[];
  sessionScopes: { id: string; classId: string; labId: string }[];
};

function isSavedSchedule(value: unknown): value is Jadwal {
  if (typeof value !== 'object' || value === null) return false;
  const data = value as Record<string, unknown>;
  const fields = ['id', 'kelasId', 'praktikumId', 'asistenId', 'labId', 'hari', 'jamMulai', 'jamSelesai', 'ruang', 'topik'];
  return fields.every((field) => typeof data[field] === 'string' && data[field].trim().length > 0);
}

export function postSchedule(uid: string, body: SaveSchedule): Promise<Jadwal>;
export function postSchedule(uid: string, body: ArchiveSchedule): Promise<{ id: string }>;
export function postSchedule(uid: string, body: { action: 'classes' }): Promise<ScheduleCatalog>;
export async function postSchedule(uid: string, body: SaveSchedule | ArchiveSchedule | { action: 'classes' }): Promise<Jadwal | { id: string } | ScheduleCatalog> {
  const readingCatalog = body.action === 'classes';
  const base = process.env.EXPO_PUBLIC_API_BASE_URL?.trim();
  if (!base) throw new Error('Alamat backend jadwal belum diatur (EXPO_PUBLIC_API_BASE_URL).');
  const origin = resolvePaymentApiOrigin(base, typeof __DEV__ !== 'undefined' && __DEV__);
  if (!origin) throw new Error('Gunakan HTTPS atau alamat loopback pada development build.');
  const { getFirebaseAuth } = await import('@/config/firebase');
  const auth = getFirebaseAuth();
  const user = auth.currentUser;
  if (!user || user.uid !== uid) throw new Error('Sesi login berubah. Silakan masuk kembali.');
  const token = await user.getIdToken();
  if (auth.currentUser?.uid !== uid) throw new Error('Sesi login berubah. Silakan masuk kembali.');
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 15_000);
  let response: Response;
  let payload: unknown;
  try {
    response = await fetch(`${origin}/api/practicum/schedules`, {
      method: 'POST', redirect: 'error', signal: abort.signal,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        ...(getNgrokBypassHeaders?.(origin) ?? {}),
      },
      body: JSON.stringify(body),
    });
    payload = await response.json().catch((error: unknown) => {
      if (error instanceof SyntaxError) return null;
      throw error;
    });
  } catch {
    throw new Error(readingCatalog
      ? abort.signal.aborted ? 'Waktu tunggu katalog kelas habis.' : 'Backend katalog kelas tidak dapat dihubungi. Periksa origin API dan CORS.'
      : abort.signal.aborted
      ? 'Waktu tunggu backend jadwal habis. Muat ulang jadwal untuk memeriksa hasil sebelum mencoba lagi.'
      : 'Backend jadwal tidak dapat dihubungi. Periksa koneksi dan daftar jadwal sebelum mencoba lagi.');
  } finally {
    clearTimeout(timer);
  }
  if (auth.currentUser?.uid !== uid) throw new Error('Sesi login berubah. Silakan masuk kembali.');
  if (!response.ok) {
    const error = (payload as { error?: { message?: unknown } } | null)?.error;
    if (readingCatalog) {
      if (response.status === 404) throw new Error('Endpoint katalog kelas tidak ditemukan. Periksa origin dan versi backend.');
      if (response.status === 403) throw new Error('Akses katalog kelas ditolak oleh backend atau CORS.');
      if (response.status === 401) throw new Error('Sesi login untuk katalog kelas tidak valid. Silakan masuk kembali.');
      throw new Error('Katalog kelas gagal dimuat dari backend.');
    }
    if (response.status === 503) throw new Error('Penyimpanan jadwal belum tersedia. Hubungi pengelola praktikum.');
    throw new Error(typeof error?.message === 'string' ? error.message : 'Jadwal tidak dapat disimpan.');
  }
  if (body.action === 'save' && isSavedSchedule(payload) && payload.kelasId === body.classId
    && (!body.id || body.id === payload.id)) return payload;
  if (body.action === 'archive' && typeof payload === 'object' && payload !== null
    && 'id' in payload && payload.id === body.id) {
    return { id: body.id };
  }
  if (body.action === 'classes' && typeof payload === 'object' && payload !== null) {
    const catalog = payload as Partial<ScheduleCatalog>;
    if (Array.isArray(catalog.classes) && catalog.classes.every((item) =>
      item && typeof item.id === 'string' && typeof item.nama === 'string' && typeof item.praktikumId === 'string') &&
      Array.isArray(catalog.legacySchedules) && catalog.legacySchedules.every((id) => typeof id === 'string' && id.length > 0 && !id.includes('/')) &&
      Array.isArray(catalog.legacySessions) && catalog.legacySessions.every((id) => typeof id === 'string' && id.length > 0 && !id.includes('/')) &&
      Array.isArray(catalog.members) && catalog.members.every((member) => member && member.peran === 'praktikan' &&
        typeof member.id === 'string' && typeof member.kelasId === 'string' && typeof member.nama === 'string' && typeof member.nim === 'string') &&
      Array.isArray(catalog.sessionScopes) && catalog.sessionScopes.every((scope) => scope &&
        typeof scope.id === 'string' && typeof scope.classId === 'string' && typeof scope.labId === 'string') &&
      Array.isArray(catalog.labIds) && catalog.labIds.every((id) => typeof id === 'string' && !!id && !id.includes('/')) &&
      Array.isArray(catalog.schedulingLabIds) && catalog.schedulingLabIds.every((id) => catalog.labIds?.includes(id)) &&
      catalog.legacyScheduleLabs && catalog.legacySessionLabs &&
      catalog.legacySchedules.every((id) => typeof catalog.legacyScheduleLabs?.[id] === 'string') &&
      catalog.legacySessions.every((id) => typeof catalog.legacySessionLabs?.[id] === 'string')) {
      return { classes: catalog.classes, legacySchedules: catalog.legacySchedules, legacySessions: catalog.legacySessions,
        legacyScheduleLabs: catalog.legacyScheduleLabs, legacySessionLabs: catalog.legacySessionLabs,
        members: catalog.members, sessionScopes: catalog.sessionScopes, labIds: catalog.labIds, schedulingLabIds: catalog.schedulingLabIds };
    }
  }
  throw new Error(readingCatalog
    ? 'Respons katalog kelas tidak valid. Periksa apakah origin API mengarah ke backend Prakly.'
    : 'Respons backend jadwal tidak dapat diverifikasi. Muat ulang jadwal sebelum mencoba lagi.');
}
