import { useEffect, useRef, useState } from 'react';
import { Keyboard, Pressable, StyleSheet, Text, View } from 'react-native';
import { AppButton } from '@/components/ui/AppButton';
import { AppIcon } from '@/components/ui/AppIcon';
import { FilterChip } from '@/components/ui/FilterChip';
import { FormField } from '@/components/ui/FormField';
import { InfoBanner } from '@/components/ui/InfoBanner';
import { Colors, FontFamily, FontSize, Radius, Spacing } from '@/constants/theme';
import { MapSheet } from '@/features/maps/MapSheet';
import type { ProfilPengguna } from '@/services/authService';
import type { LaboratoryCourse } from '@/services/maps/laboratories';
import { saveCourseToFirestore } from '@/services/maps/laboratoryService';

interface CourseManagementModalProps {
  visible: boolean;
  actor: ProfilPengguna;
  courses: readonly LaboratoryCourse[];
  writable: boolean;
  onClose: () => void;
  onSuccess: (message: string, savedCourse?: LaboratoryCourse) => void;
}

export function CourseManagementModal({
  visible,
  actor,
  courses,
  writable,
  onClose,
  onSuccess,
}: CourseManagementModalProps) {
  if (!visible) return null;
  return (
    <CourseManagementSheet
      actor={actor}
      courses={courses}
      writable={writable}
      onClose={onClose}
      onSuccess={onSuccess}
    />
  );
}

function CourseManagementSheet({
  actor,
  courses,
  writable,
  onClose,
  onSuccess,
}: Omit<CourseManagementModalProps, 'visible'>) {
  const [editingId, setEditingId] = useState<string | undefined>();
  const [kode, setKode] = useState('');
  const [nama, setNama] = useState('');
  const [aktif, setAktif] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const inFlight = useRef(false);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  function startCreate() {
    setEditingId(undefined);
    setKode('');
    setNama('');
    setAktif(true);
    setError(undefined);
  }

  function startEdit(course: LaboratoryCourse) {
    setEditingId(course.id);
    setKode(course.kode);
    setNama(course.nama);
    setAktif(course.aktif);
    setError(undefined);
  }

  async function handleSubmit() {
    Keyboard.dismiss();
    if (inFlight.current) return;
    if (!writable) {
      setError('Katalog mata kuliah belum terkonfirmasi dari server. Periksa koneksi lalu coba lagi.');
      return;
    }

    inFlight.current = true;
    setBusy(true);
    setError(undefined);
    try {
      const saved = await saveCourseToFirestore(actor, {
        ...(editingId ? { id: editingId } : {}),
        kode,
        nama,
        aktif,
      });
      if (!mounted.current) return;
      const msg = editingId
        ? `Mata kuliah ${saved.kode} · ${saved.nama} diperbarui.`
        : `Mata kuliah ${saved.kode} · ${saved.nama} berhasil ditambahkan.`;
      startCreate();
      onSuccess(msg, saved);
    } catch (err) {
      if (mounted.current) {
        setError(err instanceof Error ? err.message : 'Gagal menyimpan mata kuliah.');
      }
    } finally {
      inFlight.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  return (
    <MapSheet title="Kelola Mata Kuliah" onClose={onClose}>
      <View style={styles.body}>
        {!writable ? (
          <InfoBanner
            tone="warning"
            message="Menunggu konfirmasi katalog dari server Firestore sebelum mengubah mata kuliah."
          />
        ) : null}
        {error ? <InfoBanner tone="danger" message={error} /> : null}

        <View style={styles.formBox}>
          <View style={styles.formHeader}>
            <Text style={styles.sectionTitle}>
              {editingId ? 'Ubah Mata Kuliah' : 'Tambah Mata Kuliah Baru'}
            </Text>
            {editingId ? (
              <Pressable onPress={startCreate} hitSlop={8}>
                <Text style={styles.resetLink}>Batal ubah</Text>
              </Pressable>
            ) : null}
          </View>

          <FormField
            label="Kode mata kuliah"
            required
            placeholder="Contoh: IF2107"
            value={kode}
            onChangeText={setKode}
            autoCapitalize="characters"
            editable={!busy}
          />
          <FormField
            label="Nama mata kuliah"
            required
            placeholder="Contoh: Praktikum Sistem Informasi"
            value={nama}
            onChangeText={setNama}
            editable={!busy}
          />

          {editingId ? (
            <View style={styles.statusBlock}>
              <Text style={styles.fieldLabel}>Status di katalog</Text>
              <View style={styles.statusChips}>
                <FilterChip
                  label="Aktif"
                  active={aktif}
                  onPress={() => setAktif(true)}
                />
                <FilterChip
                  label="Nonaktif"
                  active={!aktif}
                  onPress={() => setAktif(false)}
                />
              </View>
            </View>
          ) : null}

          <AppButton
            label={
              busy
                ? 'Menyimpan...'
                : editingId
                  ? 'Simpan Perubahan Matkul'
                  : 'Tambah Mata Kuliah'
            }
            variant="primary"
            onPress={() => void handleSubmit()}
            loading={busy}
            disabled={busy || !writable}
          />
        </View>

        <View style={styles.listBox}>
          <Text style={styles.sectionTitle}>
            Daftar Mata Kuliah ({courses.length})
          </Text>
          {courses.length === 0 ? (
            <InfoBanner
              tone="neutral"
              message="Belum ada mata kuliah di Firestore. Tambahkan mata kuliah baru di atas."
            />
          ) : (
            <View style={styles.list}>
              {courses.map((course) => {
                const isEditing = editingId === course.id;
                return (
                  <View
                    key={course.id}
                    style={[styles.courseRow, isEditing && styles.courseRowActive]}
                  >
                    <View style={styles.courseInfo}>
                      <View style={styles.courseTitleRow}>
                        <Text style={styles.courseKode}>{course.kode}</Text>
                        <View
                          style={[
                            styles.badge,
                            course.aktif ? styles.badgeActive : styles.badgeInactive,
                          ]}
                        >
                          <Text
                            style={[
                              styles.badgeText,
                              course.aktif ? styles.badgeTextActive : styles.badgeTextInactive,
                            ]}
                          >
                            {course.aktif ? 'Aktif' : 'Nonaktif'}
                          </Text>
                        </View>
                      </View>
                      <Text style={styles.courseNama}>{course.nama}</Text>
                      <Text style={styles.courseId}>{course.id}</Text>
                    </View>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`Ubah ${course.nama}`}
                      onPress={() => startEdit(course)}
                      style={styles.editBtn}
                    >
                      <AppIcon name="sliders" size={14} color={Colors.primary} />
                    </Pressable>
                  </View>
                );
              })}
            </View>
          )}
        </View>
      </View>
    </MapSheet>
  );
}

const styles = StyleSheet.create({
  body: {
    gap: Spacing.lg,
    paddingBottom: Spacing.xl,
  },
  formBox: {
    gap: Spacing.sm,
    padding: Spacing.md,
    borderRadius: Radius.md,
    borderWidth: 1,
    borderColor: Colors.border,
    backgroundColor: Colors.listBackground,
  },
  formHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  sectionTitle: {
    fontSize: FontSize.sm,
    fontFamily: FontFamily.semibold,
    color: Colors.text,
  },
  resetLink: {
    fontSize: FontSize.xs,
    fontFamily: FontFamily.medium,
    color: Colors.primary,
  },
  fieldLabel: {
    fontSize: FontSize.xs,
    fontFamily: FontFamily.medium,
    color: Colors.textMuted,
  },
  statusBlock: {
    gap: 6,
  },
  statusChips: {
    flexDirection: 'row',
    gap: Spacing.sm,
  },
  listBox: {
    gap: Spacing.sm,
  },
  list: {
    gap: Spacing.xs,
  },
  courseRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: Spacing.sm,
    padding: Spacing.sm + 2,
    borderRadius: Radius.md,
    borderWidth: 1,
    borderColor: Colors.border,
    backgroundColor: Colors.surface,
  },
  courseRowActive: {
    borderColor: Colors.primary,
    backgroundColor: Colors.primarySoft,
  },
  courseInfo: {
    flex: 1,
    gap: 2,
  },
  courseTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.xs,
  },
  courseKode: {
    fontSize: FontSize.xs,
    fontFamily: FontFamily.semibold,
    color: Colors.primary,
  },
  badge: {
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: Radius.pill,
  },
  badgeActive: {
    backgroundColor: Colors.successSoft,
  },
  badgeInactive: {
    backgroundColor: Colors.neutralSoft,
  },
  badgeText: {
    fontSize: 10,
    fontFamily: FontFamily.medium,
  },
  badgeTextActive: {
    color: Colors.success,
  },
  badgeTextInactive: {
    color: Colors.textMuted,
  },
  courseNama: {
    fontSize: FontSize.sm,
    fontFamily: FontFamily.semibold,
    color: Colors.text,
  },
  courseId: {
    fontSize: 11,
    fontFamily: FontFamily.regular,
    color: Colors.textMuted,
  },
  editBtn: {
    width: 32,
    height: 32,
    borderRadius: Radius.pill,
    backgroundColor: Colors.primarySoft,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
