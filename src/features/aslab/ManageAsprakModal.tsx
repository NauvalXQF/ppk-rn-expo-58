import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
  provisionSingleAsprak,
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
  const [loadedClassId, setLoadedClassId] = useState('');
  const [reloadFailure, setReloadFailure] = useState<{ message: string; committed?: string }>();
  const [accountDraft, setAccountDraft] = useState<{ nama: string; email: string; nip: string }>();
  const [pendingAccount, setPendingAccount] = useState<Awaited<ReturnType<typeof provisionSingleAsprak>>>();
  const [provisioningBusy, setProvisioningBusy] = useState(false);
  const [provisioningWarning, setProvisioningWarning] = useState<string>();
  const requestVersion = useRef(0);
  const mutating = useRef(false);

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

  const loadData = useCallback(async (committed?: string) => {
    if (!activeClassId) return;
    const version = ++requestVersion.current;
    setLoading(true);
    setLoadedClassId('');
    setReloadFailure(undefined);
    try {
      const [assignedList, availableList] = await Promise.all([
        fetchClassAspraks(activeClassId, true),
        fetchAvailableAspraks(true),
      ]);
      if (requestVersion.current !== version) return;
      setAssigned(assignedList);
      setAvailable(availableList);
      setLoadedClassId(activeClassId);
      return true;
    } catch (cause) {
      if (requestVersion.current !== version) return;
      const message = cause instanceof Error ? cause.message : 'Gagal memuat daftar Asprak.';
      setReloadFailure({ message, committed });
    } finally {
      if (requestVersion.current === version) setLoading(false);
    }
  }, [activeClassId]);

  useEffect(() => {
    if (!visible || !activeClassId) return;
    let active = true;
    void Promise.resolve().then(() => { if (active) return loadData(); });
    return () => {
      active = false;
      requestVersion.current += 1;
    };
  }, [visible, activeClassId, loadData]);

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

  async function changeAssignment(
    uid: string, mutation: () => Promise<void>, committed: string, failure: string,
  ) {
    if (mutating.current || !activeClassId || loadedClassId !== activeClassId) return;
    mutating.current = true;
    setBusyUid(uid);
    setError(null);
    try {
      try {
        await mutation();
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : failure);
        return;
      }
      if (await loadData(committed)) onSuccess(committed);
    } finally {
      mutating.current = false;
      setBusyUid(null);
    }
  }

  async function saveNewAsprak() {
    if (actor.role !== 'aslab' || !activeClass || !accountDraft || mutating.current) return;
    mutating.current = true;
    setProvisioningBusy(true);
    setProvisioningWarning(undefined);
    setError(null);
    try {
      const target = { classId: activeClass.id, courseId: activeClass.courseId };
      const result = pendingAccount ?? await provisionSingleAsprak(actor, target, accountDraft);
      setPendingAccount(result);
      const accountMessage = result.created ? 'Akun Asprak berhasil dibuat.' : 'Akun Asprak yang sudah ada digunakan.';
      const activationWarning = result.activationEmailFailed
        ? ' Email aktivasi gagal dikirim. Pemilik akun dapat memakai Lupa password.'
        : '';
      try {
        await assignSingleAsprakToClass(actor, target.classId, target.courseId, result.account);
      } catch (cause) {
        const detail = cause instanceof Error ? ` ${cause.message}` : '';
        setProvisioningWarning(`${accountMessage} Penugasan kelas belum berhasil.${detail}${activationWarning}`);
        return;
      }
      setPendingAccount(undefined);
      setAccountDraft(undefined);
      if (activationWarning) setProvisioningWarning(activationWarning.trim());
      const committed = `${accountMessage} ${result.account.nama} ditugaskan ke kelas ${activeClass.nama}.`;
      if (await loadData(committed)) onSuccess(committed);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Pembuatan akun belum terkonfirmasi. Coba lagi dengan data yang sama.');
    } finally {
      setProvisioningBusy(false);
      mutating.current = false;
    }
  }

  function close() {
    if (!mutating.current) onClose();
  }

  return (
    <Modal visible={visible} animationType="slide" transparent onRequestClose={close}>
      <View style={styles.backdrop}>
        <Pressable style={StyleSheet.absoluteFill} onPress={close} />
        <View style={styles.sheet}>
          <View style={styles.header}>
            <View style={styles.headerText}>
              <Text style={styles.title}>Kelola Asprak Kelas</Text>
              <Text style={styles.subtitle}>
                Target: {activeClass ? activeClass.nama : (courseNama ?? courseId)}
              </Text>
            </View>
            <TouchableOpacity onPress={close} hitSlop={10}>
              <AppIcon name="x" size={20} color={Colors.text} />
            </TouchableOpacity>
          </View>

          {error ? <InfoBanner tone="danger" message={error} /> : null}
          {provisioningWarning ? <InfoBanner tone="warning" message={provisioningWarning} /> : null}

          {reloadFailure ? (
            <>
              <InfoBanner tone="warning" message={reloadFailure.committed
                ? `${reloadFailure.committed} Daftar Asprak belum dapat diperbarui. ${reloadFailure.message}`
                : `Daftar Asprak belum dapat dimuat. ${reloadFailure.message}`} />
              <AppButton label="Muat ulang daftar Asprak" variant="secondary" disabled={loading || busyUid !== null || provisioningBusy}
                onPress={() => { if (!mutating.current) void loadData(reloadFailure.committed); }} />
            </>
          ) : null}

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
                        if (mutating.current || pendingAccount || kelas.id === activeClassId) return;
                        requestVersion.current += 1;
                        setLoadedClassId('');
                        setReloadFailure(undefined);
                        setError(null);
                        setSelectedClassId(kelas.id);
                      }}
                    />
                  ))}
                </View>
              )}
            </View>

            {loading ? <ActivityIndicator color={Colors.primary} /> : null}
            {activeClass && loadedClassId === activeClassId ? (
              <>
                <View style={styles.section}>
                  <Text style={styles.sectionTitle}>Asprak Bertugas ({assigned.length})</Text>
                  {assigned.length === 0 ? (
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
                            disabled={busyUid !== null || provisioningBusy}
                            onPress={() => changeAssignment(
                              item.uid, () => unassignAsprakFromClass(actor, activeClass.id, item.uid),
                              `${item.nama} dicopot dari kelas ${activeClass.nama}.`, 'Gagal mencopot Asprak.',
                            )}
                          />
                        </View>
                      ))}
                    </View>
                  )}
                </View>

                <View style={styles.section}>
                  <Text style={styles.sectionTitle}>Tambahkan Akun Asprak</Text>
                  {actor.role === 'aslab' && !accountDraft ? (
                    <AppButton label="Buat akun Asprak" variant="secondary" disabled={busyUid !== null || provisioningBusy}
                      onPress={() => {
                        if (mutating.current) return;
                        setProvisioningWarning(undefined);
                        setError(null);
                        setAccountDraft({ nama: '', email: '', nip: '' });
                      }} />
                  ) : null}
                  {accountDraft ? (
                    <>
                      {([
                        ['nama', 'Nama Asprak'], ['email', 'Email Asprak'], ['nip', 'NIP / identitas'],
                      ] as const).map(([field, label]) => (
                        <FormField key={field} label={label} value={accountDraft[field]}
                          editable={!provisioningBusy && !pendingAccount}
                          autoCapitalize={field === 'email' ? 'none' : 'sentences'}
                          onChangeText={(value) => setAccountDraft((current) => current ? { ...current, [field]: value } : current)} />
                      ))}
                      <AppButton label={pendingAccount ? 'Ulangi penugasan kelas' : 'Simpan akun dan tugaskan'}
                        disabled={busyUid !== null || provisioningBusy} loading={provisioningBusy}
                        onPress={() => void saveNewAsprak()} />
                      <AppButton label="Tutup form akun" variant="ghost" disabled={provisioningBusy}
                        onPress={() => {
                          if (mutating.current) return;
                          setAccountDraft(undefined);
                          setPendingAccount(undefined);
                          setError(null);
                          if (pendingAccount) void loadData();
                        }} />
                    </>
                  ) : null}
                  <FormField
                    label="Cari Asprak"
                    placeholder="Ketik nama, email, atau NIP"
                    value={search}
                    onChangeText={setSearch}
                  />
                  {filteredCandidates.length === 0 ? (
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
                            disabled={busyUid !== null || provisioningBusy}
                            onPress={() => changeAssignment(
                              item.uid, () => assignSingleAsprakToClass(actor, activeClass.id, activeClass.courseId, item),
                              `${item.nama} berhasil ditugaskan ke kelas ${activeClass.nama}.`, 'Gagal menugaskan Asprak.',
                            )}
                          />
                        </View>
                      ))}
                    </View>
                  )}
                </View>
              </>
            ) : null}
          </ScrollView>

          <AppButton label="Tutup" variant="secondary" onPress={close} />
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
