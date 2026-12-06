// Katalog mata kuliah yang disiapkan pengelola lewat scripts/seed-courses.mjs.
// Aplikasi membaca katalog dari koleksi Firestore `courses`, jadi pilihan mata
// kuliah saat membuat kelas/lab mengikuti dokumen aktif di sana.
export const courseCatalog = [
  { id: 'praktikum-ppk', kode: 'IF2104', nama: 'Praktikum Pemrograman Komputer' },
  { id: 'praktikum-bd', kode: 'IF2105', nama: 'Praktikum Basis Data' },
  // Kode IF2106 adalah placeholder sampai kode resmi Sistem Informasi dikonfirmasi PM.
  { id: 'praktikum-si', kode: 'IF2106', nama: 'Praktikum Sistem Informasi' },
];
