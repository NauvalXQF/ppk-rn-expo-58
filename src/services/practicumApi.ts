import { getNgrokBypassHeaders, resolvePaymentApiOrigin } from '@/services/payments/paymentData';

export async function requestPracticumApi<T>(uid: string, path: string, body?: object, signal?: AbortSignal): Promise<T> {
  const base = process.env.EXPO_PUBLIC_API_BASE_URL?.trim();
  const origin = base && resolvePaymentApiOrigin(base, typeof __DEV__ !== 'undefined' && __DEV__);
  if (!origin) throw new Error('Alamat backend praktikum belum diatur atau tidak valid.');
  const { getFirebaseAuth } = await import('@/config/firebase');
  const auth = getFirebaseAuth();
  const user = auth.currentUser;
  if (user?.uid !== uid) throw new Error('Sesi login berubah. Silakan masuk kembali.');
  const token = await user.getIdToken();
  if (auth.currentUser?.uid !== uid) throw new Error('Sesi login berubah. Silakan masuk kembali.');
  const timeout = new AbortController();
  const abort = () => timeout.abort();
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  const timer = setTimeout(abort, 15_000);
  try {
    const response = await fetch(`${origin}/api/practicum/${path}`, {
      method: body ? 'POST' : 'GET', redirect: 'error', signal: timeout.signal,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...getNgrokBypassHeaders(origin),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const payload = await response.json().catch(() => null) as T | { error?: { message?: string; code?: string } } | null;
    if (auth.currentUser?.uid !== uid) throw new Error('Sesi login berubah. Silakan masuk kembali.');
    if (!response.ok) {
      const error = (payload as { error?: { message?: string; code?: string } } | null)?.error;
      throw Object.assign(new Error(error?.message ?? 'Backend praktikum menolak permintaan.'), { code: error?.code });
    }
    if (payload === null || typeof payload !== 'object') throw new Error('Respons backend praktikum tidak valid.');
    return payload as T;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}
