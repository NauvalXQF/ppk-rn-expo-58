# Keputusan PM untuk Phase 07A.1

Catatan ini merekam keputusan yang diberikan untuk Phase 07A.1. PRD, data model, dan acceptance criteria Sprint 1–4 dipertahankan sebagai dokumen historis.

| Area | Keputusan dan dampak |
| --- | --- |
| Membership Praktikan | Praktikan boleh aktif pada beberapa mata kuliah, dengan maksimal satu kelas aktif per mata kuliah. Membership dan koordinasi kanonis tetap berlaku. |
| Penugasan Asprak | Asprak boleh ditugaskan pada beberapa kelas. PM menyebut kondisi existing satu kelas satu lab dan kemungkinan bentrok jadwal. Kardinalitas final kelas–lab belum dipastikan. Relasi dan validasi konflik existing tetap dipakai. |
| Sesi pengganti | Sesi boleh berada di luar slot reguler. Referensi tetap berasal dari jadwal aktif kelas dan lab terkait. Jika ada slot reguler yang tepat, gunakan referensi dari slot itu. Jika beberapa referensi memenuhi syarat, petugas memilihnya. Sprint 2 mensyaratkan CRUD sesi dan validasi waktu, tetapi tidak merinci sesi pengganti. |
| Scope Aslab | Aslab mengelola semua mata kuliah tanpa pembatasan berdasarkan `managedCourseIds`. Ini berbeda dari batas tanggung jawab mata kuliah yang dicatat di PRD dan data model Sprint 4. |
| Provisioning Asprak | Aslab boleh membuat akun Asprak individual melalui mekanisme provisioning backend existing. |
| Pembayaran | Backend boleh memfinalisasi settlement berdasarkan GET status Midtrans terverifikasi, selain webhook tervalidasi. AC-05 Sprint 4 mencatat webhook sebagai satu-satunya pemicu finalisasi. |
| Dashboard Aslab | Total Praktikan adalah jumlah dokumen membership aktif yang sah. Dua UID dengan tiga membership aktif dihitung tiga. Ini memperjelas hitungan dokumen aktif dalam T-09 dan menerapkan scope global Aslab. |

Referensi historis: [PRD Sprint 2](sprint-2/prd.md), [PRD Sprint 4](sprint-4/prd.md), [Data model Sprint 4](sprint-4/data-model.md), [Acceptance criteria Sprint 4](sprint-4/acceptance-criteria.md).
