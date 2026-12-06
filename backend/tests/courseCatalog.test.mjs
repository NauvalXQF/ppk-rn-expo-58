import assert from 'node:assert/strict';
import { test } from 'node:test';
import { courseCatalog } from '../scripts/courseCatalog.mjs';

test('course catalog offers PPK, Basis Data and Sistem Informasi with unique ids and codes', () => {
  assert.deepEqual(courseCatalog.map(({ id }) => id), ['praktikum-ppk', 'praktikum-bd', 'praktikum-si']);
  assert.equal(new Set(courseCatalog.map(({ id }) => id)).size, courseCatalog.length);
  assert.equal(new Set(courseCatalog.map(({ kode }) => kode)).size, courseCatalog.length);
  for (const course of courseCatalog) {
    assert.match(course.id, /^[a-z0-9-]+$/);
    assert.ok(course.kode.trim() && course.nama.trim());
  }
});
