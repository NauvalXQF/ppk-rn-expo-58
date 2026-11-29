import { resolvePaymentApiOrigin } from '@/services/payments/paymentData';
import type { Jadwal } from '@/types/models';

type SaveSchedule = {
  action: 'save'; id?: string; classId: string; labId?: string; hari: string;
  jamMulai: string; jamSelesai: string; topik: string;
};
type ArchiveSchedule = { action: 'archive'; id: string };

function isSavedSchedule(value: unknown): value is Jadwal {
  if (typeof value !== 'object' || value === null) return false;
  const data = value as Record<string, unknown>;
  const fields = ['id', 'kelasId', 'praktikumId', 'asistenId', 'labId', 'hari', 'jamMulai', 'jamSelesai', 'ruang', 'topik'];
  return fields.every((field) => typeof data[field] === 'string' && data[field].trim().length > 0);
}

export function postSchedule(uid: string, body: SaveSchedule): Promise<Jadwal>;
export function postSchedule(uid: string, body: ArchiveSchedule): Promise<{ id: string }>;
export async function postSchedule(uid: string, body: SaveSchedule | ArchiveSchedule): Promise<Jadwal | { id: string }> {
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
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    payload = await response.json().catch((error: unknown) => {
      if (error instanceof SyntaxError) return null;
      throw error;
    });
  } catch {
    throw new Error(abort.signal.aborted
      ? 'Waktu tunggu backend jadwal habis. Muat ulang jadwal untuk memeriksa hasil sebelum mencoba lagi.'
      : 'Backend jadwal tidak dapat dihubungi. Periksa koneksi dan daftar jadwal sebelum mencoba lagi.');
  } finally {
    clearTimeout(timer);
  }
  if (auth.currentUser?.uid !== uid) throw new Error('Sesi login berubah. Silakan masuk kembali.');
  if (!response.ok) {
    const error = (payload as { error?: { message?: unknown } } | null)?.error;
    if (response.status === 503) throw new Error('Penyimpanan jadwal belum tersedia. Hubungi pengelola praktikum.');
    throw new Error(typeof error?.message === 'string' ? error.message : 'Jadwal tidak dapat disimpan.');
  }
  if (body.action === 'save' && isSavedSchedule(payload) && payload.kelasId === body.classId
    && (!body.id || body.id === payload.id)) return payload;
  if (body.action === 'archive' && typeof payload === 'object' && payload !== null
    && 'id' in payload && payload.id === body.id) {
    return { id: body.id };
  }
  throw new Error('Respons backend jadwal tidak dapat diverifikasi. Muat ulang jadwal sebelum mencoba lagi.');
}
