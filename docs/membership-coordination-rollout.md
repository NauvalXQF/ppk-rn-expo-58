# Rollout koordinasi membership

Setiap membership Praktikan aktif memiliki pointer di `membershipCoordination/{uid}/courses/{courseId}` yang berisi `memberId` dan `classId`. `classMembers` tetap menjadi sumber akses dan histori. Executor hanya membuat pointer yang belum ada.

## Persiapan dan cutover

1. Dapatkan persetujuan PM untuk penanganan anomali dan jadwal cutover. Catat operator, project `ppk-reactnative`, database `(default)`, revisi client/backend/Rules, dan rencana rollback.
2. Bekukan semua penulisan membership. Hentikan akses tulis dari client lama dan baru, backend, job, skrip Admin, serta operator konsol. Matikan worker notifikasi selama fase validasi. Pertahankan freeze hingga pengujian selesai.
3. Ambil backup konsisten setelah freeze. Simpan metadata Auth yang diperlukan, profil, kelas, course, membership, pointer, marker, Rules aktif, dan versi client/backend sebelumnya. Batasi akses ke backup dan verifikasi bahwa backup dapat dibaca.
4. Tinjau anomali dengan PM. Terapkan hanya tindakan yang disetujui melalui prosedur terpisah. Jangan mengubah histori yatim. Ambil ulang snapshot operasional setelah keputusan diaplikasikan.
5. Jalankan dry-run baru dengan Application Default Credentials yang berwenang dan tanpa variabel emulator. Tinjau jumlah membership aktif, daftar pointer yang akan dibuat, dan semua blocker. Planner offline tetap tersedia untuk meninjau snapshot tanpa koneksi cloud.

   ```text
   node scripts/plan-membership-coordination.cjs offline-snapshot.json
   node scripts/backfill-membership-coordination.cjs --project ppk-reactnative
   ```

6. Setelah persetujuan apply, gunakan SHA-256 dari dry-run terbaru. `--writers-frozen` adalah pernyataan operator bahwa freeze sudah diverifikasi. Executor tidak mengendalikan proses atau akses operator lain.

   ```text
   node scripts/backfill-membership-coordination.cjs --project ppk-reactnative --apply --confirm-project ppk-reactnative --expect-snapshot <snapshotHash> --writers-frozen
   ```

   Apply membaca ulang data, marker, dan pointer dalam transaksi yang sama dengan pembuatan pointer. Snapshot berubah, marker siap, referensi tidak sah, atau konflik berarti tidak ada write. Simpan hasil perintah sebagai bukti. Jika respons commit tidak diterima, audit dan lakukan dry-run baru sebelum mencoba lagi. Executor menolak rencana yang melebihi 450 pembuatan pointer.

7. Jalankan dry-run ulang. Pastikan nol blocker, nol pointer yang perlu dibuat, dan setiap pasangan aktif menunjuk satu dokumen kanonis. Nilai hash setelah apply akan berubah saat pointer dibuat. Rerun dengan hash baru menghasilkan no-op.
8. Cutover client/backend yang kompatibel dan deploy Rules recovery dengan marker belum ada atau `ready=false`. Pertahankan freeze. Client lama tidak bisa membuat, mentransfer, atau mencabut membership melalui Rules baru.
9. Verifikasi Rules aktif, versi client, dan otorisasi Aslab/Asprak/Praktikan secara read-only. Pastikan akses histori valid, marker belum aktif, indeks `attendances.uid` siap, dan semua writer yang akan dibuka memakai koordinasi.
10. Setelah persetujuan akhir, operator terotorisasi mengatur `membershipCoordinationConfig/rollout.ready=true`. Executor tidak mengatur marker.
11. Jalankan pengujian cloud terkontrol dengan akun dan data yang disetujui. Cek membership dan pointer sebelum dan sesudah operasi, transfer dalam satu course, independensi course lain, dan penolakan akses di luar scope. Biarkan worker nonaktif hingga outbox dan kredensial FCM ditinjau.
12. Buka writer yang kompatibel setelah hasil validasi disetujui. Pantau kegagalan otorisasi, konflik transaksi, dan ketidaksesuaian pointer.
13. Jika gagal, bekukan kembali writer. Nonaktifkan marker, kembalikan pasangan Rules/client/backend yang kompatibel, lalu audit membership dan pointer dari snapshot terbaru. Rekonsiliasi write yang terjadi setelah cutover sebelum memulihkan data. Pertahankan backup dan jangan menghapus pointer atau histori secara otomatis.

## Konfigurasi backend untuk pengujian normal

- Gunakan project `ppk-reactnative`, kredensial Admin yang disetujui, dan hilangkan override emulator. Arahkan ngrok ke backend lokal yang telah disahkan. Verifikasi URL publik terbaru dan `EXPO_PUBLIC_API_BASE_URL`.
- Isi `CORS_ALLOWED_ORIGINS` dengan origin Web yang diperlukan. Aktifkan `SCHEDULE_WRITES_ENABLED` dan `PROVISIONING_ALLOW_CREATE` hanya untuk pengujian cloud terotorisasi.
- Gunakan Midtrans Sandbox dengan `MIDTRANS_IS_PRODUCTION=false`, konfigurasi autentikasi callback yang disetujui, dan koordinasi order historis terpisah. Pemeriksaan status melalui aplikasi dapat menulis Firestore setelah finalisasi.
- Set `PAYMENT_NOTIFICATION_WORKER=false` selama setup dan verifikasi awal. Sebelum mengaktifkan worker, tinjau job outbox lama, kredensial FCM v1, dan kebutuhan token akses Expo Push.
