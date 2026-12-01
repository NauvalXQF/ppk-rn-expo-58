# Backend Lokal PPK

Untuk kontrak provisioning, pembayaran, webhook, worker, dan langkah uji Sandbox, baca [Integrasi Lokal Pembayaran Sprint 4](./SPRINT-4.md).

Backend Express menyediakan API praktikum, provisioning, pembayaran, dan notifikasi dengan autentikasi Firebase.

## Persiapan

Gunakan Node.js 22, minimal 22.17.0, dan npm. Jalankan perintah dari root repository.

```powershell
Set-Location backend
npm ci
if (-not (Test-Path -LiteralPath .env)) {
  Copy-Item -LiteralPath .env.example -Destination .env
}
```

- Isi `FIREBASE_PROJECT_ID` di `backend/.env` agar cocok dengan proyek Firebase tim. Untuk service account, tempatkan JSON di luar repository dan isi `GOOGLE_APPLICATION_CREDENTIALS` dengan path absolut. Pada Windows dapat digunakan path dengan garis miring seperti `C:/Users/nama/private/firebase-admin.json`. Gunakan tanda kutip bila path berisi spasi.
- Jika Application Default Credentials sudah tersedia untuk user lokal, `GOOGLE_APPLICATION_CREDENTIALS` dapat dikosongkan. Firebase Admin mengikuti urutan pencarian ADC.
- Pertahankan `MIDTRANS_IS_PRODUCTION=false`. Field `MIDTRANS_SERVER_KEY` dan `MIDTRANS_SIGNATURE_SECRET_KEY` boleh kosong selama fase fondasi.
- Simpan kredensial di luar source, bundle Expo, dan log. Node memuat `.env` di skrip `dev`/`start`. Variabel yang sudah disetel di environment shell mempunyai prioritas.

## Menjalankan server

```powershell
npm run dev
```

Untuk menjalankan hasil kompilasi, gunakan `npm run build`, lalu `npm start`. Hentikan server dengan Ctrl+C. Jalankan ulang proses setelah mengubah konfigurasi environment.

Default bind adalah `127.0.0.1:3000`. Atur `EXPO_PUBLIC_API_BASE_URL` di root ke origin backend tanpa path. Expo Web lokal dapat memakai `http://127.0.0.1:3000`. Android Emulator dapat memakai `http://10.0.2.2:3000` pada development build, dan Android fisik dapat memakai origin HTTPS yang disetujui tim.

Atur `CORS_ALLOWED_ORIGINS` pada `backend/.env` ke origin halaman Expo Web yang tepat, misalnya `http://localhost:8081,http://127.0.0.1:8081`. Untuk halaman Expo Web melalui HTTPS, gunakan origin halaman tersebut. Restart backend setelah perubahan konfigurasi dan restart Expo setelah perubahan alamat API.

## Health check

```powershell
Invoke-RestMethod -Uri 'http://127.0.0.1:3000/api/health'
```

Respons HTTP 200 mempunyai body `{ "status": "ok" }`. Endpoint ini mengukur liveness HTTP tanpa memeriksa akses Firebase.

Jika memakai tunnel, periksa `/api/health` pada alamat lokal dan alamat HTTPS. Jika lokal mengembalikan JSON 200 dan tunnel mengembalikan HTML 404, periksa sesi tunnel dan kecocokan target port dengan proses Express. Setelah health berfungsi, uji preflight dengan header `Origin` dari halaman Web serta header berikut.

```powershell
curl.exe -i -X OPTIONS http://127.0.0.1:3000/api/practicum/schedules -H "Origin: http://localhost:8081" -H "Access-Control-Request-Method: POST" -H "Access-Control-Request-Headers: authorization,content-type"
```

Origin yang diizinkan mendapat 204 sebelum autentikasi. Origin di luar allowlist mendapat 403. Katalog kelas memakai POST dengan `{"action":"classes"}` dan Firebase ID token Asprak.

## Verifikasi

```powershell
npm run typecheck
npm run lint
npm test
```

Test menjalankan app pada port loopback sementara dan memakai adapter identitas palsu. Jika sandbox Windows menghalangi isolasi proses dengan `spawn EPERM`, jalankan runner yang sama tanpa isolasi proses.

```powershell
node --experimental-strip-types --experimental-test-isolation=none --test 'tests/*.test.mjs'
```

API error memakai `{ error: { code, message, requestId } }`. Middleware autentikasi untuk rute terproteksi mengambil UID dari Firebase ID token yang diverifikasi, lalu membaca role dari `users/{uid}`. Profil legacy `asisten` dipetakan ke `asprak`. Rute yang memakai middleware tetap bertanggung jawab memeriksa scope resource.

`.easignore` di root mengecualikan backend dan berkas kredensial dari arsip Expo sambil menyertakan konfigurasi Android klien `google-services.json`. Simpan service account di luar repository.

## Kontrak presensi dan notifikasi

- `POST /api/practicum/attendance` menerima `sessionId`, `latitude`, `longitude`, serta `accuracy` dan `catatan` opsional. UID berasal dari token. Backend memeriksa keanggotaan, waktu WIB, status sesi, serta koordinat dan radius master lab, lalu menyimpan presensi, denda dan antrean secara atomik. Klien menerima 201 dan data presensi.
- `GET /api/practicum/attendance-history` mengembalikan presensi milik pemanggil beserta metadata sesi untuk tampilan riwayat. Siapkan indeks single-field cakupan collection group `attendances.uid` pada proyek tujuan sebelum cutover.
- `POST /api/practicum/activity-notifications` menerima jenis event dan ID sesi, jadwal, atau izin. Backend memvalidasi scope dan memilih penerima. `GET /api/practicum/notification-inbox` mengembalikan tampilan inbox milik pemanggil. Worker existing mengirim push dari outbox saat `PAYMENT_NOTIFICATION_WORKER` diaktifkan di lingkungan yang dituju.

Siapkan backend dan indeks sebelum cutover frontend bersama Firestore Rules. Setelah Rules memblokir jalur tulis klien, klien lama perlu diperbarui untuk presensi, waiver izin yang memiliki denda, dan notifikasi. Validasi jarak di backend tetap bergantung pada koordinat yang dilaporkan perangkat.
