import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { AppButton } from '@/components/ui/AppButton';
import { AppIcon } from '@/components/ui/AppIcon';
import { FilterChip } from '@/components/ui/FilterChip';
import { FormField } from '@/components/ui/FormField';
import { InfoBanner } from '@/components/ui/InfoBanner';
import { Colors, FontFamily, FontSize, Radius, Spacing } from '@/constants/theme';
import {
  assignSingleAsprakToClass,
  fetchActiveClasses,
  fetchAvailableAspraks,
  fetchClassAspraks,
  unassignAsprakFromClass,
  type AvailableAsprak,
  type ClassAssignment,
} from '@/services/aslab/labAssignmentService';
import type { ProfilPengguna } from '@/services/authService';

interface ManageAsprakModalProps {
  visible: boolean;
  actor: ProfilPengguna;
  courseId: string;
  courseNama?: string;
  initialClassId?: string;
  onClose: () => void;
  onSuccess: (message: string) => void;
}

export function ManageAsprakModal(props: ManageAsprakModalProps) {
  return props.visible && props.courseId
    ? <ManageAsprakClass key={`${props.courseId}:${props.initialClassId ?? ''}`} {...props} />
    : null;
}

function ManageAsprakClass({
  visible,
  actor,
  courseId,
  courseNama,
  initialClassId,
  onClose,
  onSuccess,
}: ManageAsprakModalProps) {
  const [classes, setClasses] = useState<Awaited<ReturnType<typeof fetchActiveClasses>>>([]);
  const [selectedClassId, setSelectedClassId] = useState(initialClassId ?? '');
  const [loadingClasses, setLoadingClasses] = useState(true);
  const [assigned, setAssigned] = useState<ClassAssignment[]>([]);
  const [available, setAvailable] = useState<AvailableAsprak[]>([]);
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(false);
  const [busyUid, setBusyUid] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const activeClass =
    classes.find((item) => item.id === selectedClassId) ?? classes[0];
  const activeClassId = activeClass?.id ?? '';

  useEffect(() => {
    if (!visible || !courseId) return;
    let active = true;
    Promise.resolve()
      .then(() => {
        if (!active) return;
        setLoadingClasses(true);
        setError(null);
        return fetchActiveClasses(courseId);
      })
      .then((list) => {
        if (!active || !list) return;
        setClasses(list);
        setSelectedClassId((prev) =>
          list.some((item) => item.id === prev) ? prev : (list[0]?.id ?? ''),
        );
      })
      .catch((err) => {
        if (active) setError(err instanceof Error ? err.message : 'Gagal memuat daftar kelas.');
      })
      .finally(() => {
        if (active) setLoadingClasses(false);
      });
    return () => {
      active = false;
    };
  }, [visible, courseId]);

  const loadData = useCallback(async () => {
    if (!activeClassId) return;
    setLoading(true);
    setError(null);
    try {
      const [assignedList, availableList] = await Promise.all([
        fetchClassAspraks(activeClassId),
        fetchAvailableAspraks(),
      ]);
      setAssigned(assignedList);
      setAvailable(availableList);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal memuat daftar Asprak.');
    } finally {
      setLoading(false);
    }
  }, [activeClassId]);

  useEffect(() => {
    if (!visible || !activeClassId) return;
    let active = true;
    Promise.resolve()
      .then(() => {
        if (!active) return;
        setLoading(true);
        setError(null);
        return Promise.all([fetchClassAspraks(activeClassId), fetchAvailableAspraks()]);
      })
      .then((res) => {
        if (!active || !res) return;
        const [assignedList, availableList] = res;
        setAssigned(assignedList);
        setAvailable(availableList);
      })
      .catch((err) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : 'Gagal memuat daftar Asprak.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [visible, activeClassId]);

  const assignedUids = useMemo(() => new Set(assigned.map((a) => a.uid)), [assigned]);

  const filteredCandidates = useMemo(() => {
    const keyword = search.trim().toLowerCase();
    return available
      .filter((item) => !assignedUids.has(item.uid))
      .filter((item) => {
        if (!keyword) return true;
        return (
          item.nama.toLowerCase().includes(keyword) ||
          item.email.toLowerCase().includes(keyword) ||
          item.nip.toLowerCase().includes(keyword)
        );
      });
  }, [available, assignedUids, search]);

  async function handleAssign(item: AvailableAsprak) {
    if (!activeClass) return;
    setBusyUid(item.uid);
    setError(null);
    try {
      await assignSingleAsprakToClass(actor, activeClass.id, activeClass.courseId, item);
      await loadData();
      onSuccess(`${item.nama} berhasil ditugaskan ke kelas ${activeClass.nama}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal menugaskan Asprak.');
    } finally {
      setBusyUid(null);
    }
  }

  async function handleUnassign(item: ClassAssignment) {
    if (!activeClass) return;
    setBusyUid(item.uid);
    setError(null);
    try {
      await unassignAsprakFromClass(actor, activeClass.id, item.uid);
      await loadData();
      onSuccess(`${item.nama} dicopot dari kelas ${activeClass.nama}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal mencopot Asprak.');
    } finally {
      setBusyUid(null);
    }
  }

  return (
    <Modal visible={visible} animationType="slide" transparent onRequestClose={onClose}>
      <View style={styles.backdrop}>
        <Pressable style={StyleSheet.absoluteFill} onPress={onClose} />
        <View style={styles.sheet}>
          <View style={styles.header}>
            <View style={styles.headerText}>
              <Text style={styles.title}>Kelola Asprak Kelas</Text>
              <Text style={styles.subtitle}>
                Target: {activeClass ? activeClass.nama : (courseNama ?? courseId)}
              </Text>
            </View>
            <TouchableOpacity onPress={onClose} hitSlop={10}>
              <AppIcon name="x" size={20} color={Colors.text} />
            </TouchableOpacity>
          </View>

          {error ? <InfoBanner tone="danger" message={error} /> : null}

          <ScrollView style={styles.scrollBody} contentContainerStyle={styles.scrollContent}>
            <View style={styles.section}>
              <Text style={styles.sectionTitle}>Pilih Kelas</Text>
              {loadingClasses ? (
                <ActivityIndicator color={Colors.primary} />
              ) : classes.length === 0 ? (
                <InfoBanner
                  tone="warning"
                  message="Belum ada kelas aktif pada mata kuliah ini. Buat kelas terlebih dahulu."
                />
              ) : (
                <View style={styles.classChipRow}>
                  {classes.map((kelas) => (
                    <FilterChip
                      key={kelas.id}
                      label={kelas.nama}
                      active={kelas.id === activeClassId}
                      onPress={() => {
                        setAssigned([]);
                        setSelectedClassId(kelas.id);
                      }}
                    />
                  ))}
                </View>
              )}
            </View>

            {activeClass ? (
              <>
                <View style={styles.section}>
                  <Text style={styles.sectionTitle}>Asprak Bertugas ({assigned.length})</Text>
                  {loading && assigned.length === 0 ? (
                    <ActivityIndicator color={Colors.primary} />
                  ) : assigned.length === 0 ? (
                    <InfoBanner
                      tone="neutral"
                      message="Belum ada Asprak yang ditugaskan ke kelas ini."
                    />
                  ) : (
                    <View style={styles.list}>
                      {assigned.map((item) => (
                        <View key={item.id || item.uid} style={styles.rowCard}>
                          <View style={styles.rowInfo}>
                            <Text style={styles.rowName}>{item.nama}</Text>
                            <Text style={styles.rowMeta}>
                              {item.nip ? `${item.nip} · ` : ''}
                              {item.email}
                            </Text>
                          </View>
                          <AppButton
                            label={busyUid === item.uid ? 'Memproses...' : 'Copot'}
                            variant="danger"
                            size="sm"
                            disabled={busyUid !== null}
                            onPress={() => handleUnassign(item)}
                          />
                        </View>
                      ))}
                    </View>
                  )}
                </View>

                <View style={styles.section}>
                  <Text style={styles.sectionTitle}>Tambahkan Akun Asprak</Text>
                  <FormField
                    label="Cari Asprak"
                    placeholder="Ketik nama, email, atau NIP"
                    value={search}
                    onChangeText={setSearch}
                  />
                  {loading && available.length === 0 ? (
                    <ActivityIndicator color={Colors.primary} />
                  ) : filteredCandidates.length === 0 ? (
                    <InfoBanner
                      tone="neutral"
                      message={
                        search.trim()
                          ? 'Tidak ada akun Asprak yang cocok dengan pencarian.'
                          : 'Semua akun Asprak terdaftar sudah ditugaskan ke kelas ini.'
                      }
                    />
                  ) : (
                    <View style={styles.list}>
                      {filteredCandidates.map((item) => (
                        <View key={item.uid} style={styles.rowCard}>
                          <View style={styles.rowInfo}>
                            <Text style={styles.rowName}>{item.nama}</Text>
                            <Text style={styles.rowMeta}>
                              {item.nip ? `${item.nip} · ` : ''}
                              {item.email || item.uid}
                            </Text>
                          </View>
                          <AppButton
                            label={busyUid === item.uid ? 'Memproses...' : 'Tugaskan'}
                            variant="primary"
                            size="sm"
                            disabled={busyUid !== null}
                            onPress={() => handleAssign(item)}
                          />
                        </View>
                      ))}
                    </View>
                  )}
                </View>
              </>
            ) : null}
          </ScrollView>

          <AppButton label="Tutup" variant="secondary" onPress={onClose} />
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(15, 23, 42, 0.45)',
    justifyContent: 'flex-end',
  },
  sheet: {
    backgroundColor: Colors.surface,
    borderTopLeftRadius: Radius.xl,
    borderTopRightRadius: Radius.xl,
    padding: Spacing.lg,
    gap: Spacing.md,
    maxHeight: '88%',
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: Spacing.sm,
  },
  headerText: {
    flex: 1,
    gap: 2,
  },
  title: {
    fontSize: FontSize.lg,
    fontFamily: FontFamily.semibold,
    color: Colors.text,
  },
  subtitle: {
    fontSize: FontSize.xs,
    fontFamily: FontFamily.regular,
    color: Colors.textMuted,
  },
  scrollBody: {
    maxHeight: 440,
  },
  scrollContent: {
    gap: Spacing.lg,
    paddingBottom: Spacing.sm,
  },
  section: {
    gap: Spacing.sm,
  },
  classChipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: Spacing.xs,
  },
  sectionTitle: {
    fontSize: FontSize.sm,
    fontFamily: FontFamily.semibold,
    color: Colors.text,
  },
  list: {
    gap: Spacing.xs,
  },
  rowCard: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: Spacing.sm,
    backgroundColor: Colors.neutralSoft,
    borderRadius: Radius.md,
    padding: Spacing.sm,
    borderWidth: 1,
    borderColor: Colors.border,
  },
  rowInfo: {
    flex: 1,
    gap: 2,
  },
  rowName: {
    fontSize: FontSize.sm,
    fontFamily: FontFamily.semibold,
    color: Colors.text,
  },
  rowMeta: {
    fontSize: FontSize.xs,
    fontFamily: FontFamily.regular,
    color: Colors.textMuted,
  },
});
