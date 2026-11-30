import React, { useEffect, useState } from 'react';
import {
  Modal,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { AppButton } from '@/components/ui/AppButton';
import { AppIcon } from '@/components/ui/AppIcon';
import { FilterChip } from '@/components/ui/FilterChip';
import { InfoBanner } from '@/components/ui/InfoBanner';
import {
  Colors,
  FontFamily,
  FontSize,
  Radius,
  Shadow,
  Spacing,
} from '@/constants/theme';
import type { ProfilPengguna } from '@/services/authService';
import {
  fetchLabAspraks,
  fetchActiveClasses,
  fetchClassMembers,
  transferAsprak,
  transferPraktikan,
  type ClassMember,
  type LabAssignment,
} from '@/services/aslab/labAssignmentService';
import type { Laboratory } from '@/types/laboratory';

export interface MemberTransferModalProps {
  visible: boolean;
  actor: ProfilPengguna;
  laboratories: readonly Laboratory[];
  courseId?: string;
  onClose: () => void;
  onSuccess: (message: string) => void;
}

export function MemberTransferModal(props: MemberTransferModalProps) {
  return props.visible ? <OpenMemberTransferModal {...props} /> : null;
}

function OpenMemberTransferModal({
  visible,
  actor,
  laboratories,
  courseId,
  onClose,
  onSuccess,
}: MemberTransferModalProps) {
  const [transferType, setTransferType] = useState<'praktikan' | 'asprak'>('praktikan');
  const [classes, setClasses] = useState<Awaited<ReturnType<typeof fetchActiveClasses>>>([]);
  const [classError, setClassError] = useState<string | null>(null);
  const [selectedFromId, setSelectedFromId] = useState('');
  const [selectedToId, setSelectedToId] = useState('');
  const [members, setMembers] = useState<ClassMember[]>([]);
  const [aspraks, setAspraks] = useState<LabAssignment[]>([]);
  const [selectedMemberId, setSelectedMemberId] = useState<string>('');
  const [loadedSource, setLoadedSource] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isPraktikan = transferType === 'praktikan';
  const scopeLabel = isPraktikan ? 'Kelas' : 'Laboratorium';
  const choices = isPraktikan
    ? classes.filter((kelas) => kelas.courseId === courseId).map((kelas) => ({ ...kelas, description: kelas.courseId }))
    : laboratories.filter((lab) => lab.aktif).map((lab) => ({ ...lab, description: `${lab.kode} · ${lab.gedung}` }));
  const fromId = choices.find((item) => item.id === selectedFromId)?.id ?? choices[0]?.id ?? '';
  const targets = choices.filter((item) => item.id !== fromId);
  const target = targets.find((item) => item.id === selectedToId) ?? targets[0];
  const toId = target?.id ?? '';
  const source = `${transferType}:${fromId}`;
  const loadingMembers = Boolean(fromId) && loadedSource !== source;

  useEffect(() => {
    if (!visible || !courseId) return;
    let active = true;
    void fetchActiveClasses(courseId).then((result) => {
      if (active) setClasses(result);
    }).catch(() => {
      if (active) setClassError('Daftar kelas belum dapat dimuat.');
    });
    return () => { active = false; };
  }, [visible, courseId]);

  useEffect(() => {
    let active = true;

    async function loadMembers() {
      try {
        if (transferType === 'praktikan') {
          const data = await fetchClassMembers(fromId);
          if (active) {
            setMembers(data);
            setSelectedMemberId(data.length > 0 ? (data[0].uid || data[0].nim) : '');
            setError(null);
          }
        } else {
          const data = await fetchLabAspraks(fromId);
          if (active) {
            setAspraks(data);
            setSelectedMemberId(data.length > 0 ? (data[0].uid || data[0].nip) : '');
            setError(null);
          }
        }
      } catch (err) {
        if (active) {
          setError(err instanceof Error ? err.message : 'Gagal memuat anggota');
        }
      } finally {
        if (active) setLoadedSource(source);
      }
    }

    void Promise.resolve().then(() => {
      if (!active) return;
      setMembers([]);
      setAspraks([]);
      setSelectedMemberId('');
      setLoadedSource('');
      setError(null);
      if (visible && fromId) return loadMembers();
    });

    return () => {
      active = false;
    };
  }, [visible, fromId, source, transferType]);

  async function handleTransfer() {
    if (loadingMembers || submitting) return;
    if (!fromId || !target || !selectedMemberId) {
      setError(`Lengkapi ${scopeLabel.toLowerCase()} asal, tujuan, dan anggota yang dipindahkan.`);
      return;
    }
    if (!target.courseId) {
      setError('Pilih laboratorium tujuan yang sudah tertaut ke mata kuliah.');
      return;
    }

    setSubmitting(true);
    setError(null);

    try {
      if (transferType === 'praktikan') {
        const targetMember = members.find((m) => (m.uid || m.nim) === selectedMemberId);
        if (!targetMember) throw new Error('Praktikan tidak ditemukan.');
        await transferPraktikan(actor, fromId, toId, targetMember);
        onSuccess(`Praktikan ${targetMember.nama} berhasil dipindahkan ke ${target.nama}.`);
      } else {
        const targetAsprak = aspraks.find((a) => (a.uid || a.nip) === selectedMemberId);
        if (!targetAsprak) throw new Error('Asprak tidak ditemukan.');
        await transferAsprak(actor, fromId, toId, targetAsprak, { targetCourseId: target.courseId });
        onSuccess(`Asprak ${targetAsprak.nama} berhasil dipindahkan ke laboratorium baru.`);
      }
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Pemindahan anggota gagal.');
    } finally {
      setSubmitting(false);
    }
  }

  if (!visible) return null;

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={() => { if (!submitting) onClose(); }}>
      <View style={styles.modalOverlay}>
        <View style={styles.bottomSheet}>
          {/* Header */}
          <View style={styles.header}>
            <View style={styles.handleBar} />
            <View style={styles.headerTitleRow}>
              <View style={styles.iconCircle}>
                <AppIcon name="repeat" size={18} color={Colors.primary} />
              </View>
                <Text style={styles.headerTitle}>Pindahkan Anggota</Text>
            </View>
            <Text style={styles.headerSubtitle}>
              Memindahkan keanggotaan tanpa mengubah jadwal sesi praktikum.
            </Text>
          </View>

          {/* Type Toggle: Praktikan vs Asprak */}
          <View style={styles.typeToggleRow}>
            <FilterChip
              label="Praktikan"
              active={transferType === 'praktikan'}
              onPress={() => {
                if (submitting || isPraktikan) return;
                setLoadedSource('');
                setTransferType('praktikan');
              }}
            />
            <FilterChip
              label="Asprak"
              active={transferType === 'asprak'}
              onPress={() => {
                if (submitting || !isPraktikan) return;
                setLoadedSource('');
                setTransferType('asprak');
              }}
            />
          </View>

          {error || (isPraktikan && classError) ? (
            <View style={styles.bannerMargin}>
              <InfoBanner tone="danger" message={error ?? classError ?? ''} />
            </View>
          ) : null}

          {/* Form Content */}
          <ScrollView
            style={styles.scrollBody}
            contentContainerStyle={styles.formContent}
            showsVerticalScrollIndicator={true}
          >
            {/* Lab Asal */}
            <Text style={styles.sectionLabel}>{scopeLabel} Asal</Text>
            <View style={styles.chipScroll}>
              {choices.map((lab) => (
                  <TouchableOpacity
                    key={lab.id}
                    style={[
                      styles.choiceCard,
                      fromId === lab.id && styles.choiceCardSelected,
                    ]}
                    onPress={() => {
                      if (submitting || fromId === lab.id) return;
                      setLoadedSource('');
                      setSelectedFromId(lab.id);
                    }}
                  >
                    <Text
                      style={[
                        styles.choiceCardTitle,
                        fromId === lab.id && styles.choiceCardTextSelected,
                      ]}
                    >
                      {lab.nama}
                    </Text>
                    <Text
                      style={[
                        styles.choiceCardSub,
                        fromId === lab.id && styles.choiceCardTextSelected,
                      ]}
                    >
                      {lab.description}
                    </Text>
                  </TouchableOpacity>
                ))}
            </View>

            {/* Anggota yang Dipindahkan */}
            <Text style={styles.sectionLabel}>
              Pilih {transferType === 'praktikan' ? 'Praktikan' : 'Asprak'} Terdaftar
            </Text>
            {loadingMembers ? (
              <Text style={styles.hintText}>Memuat anggota…</Text>
            ) : transferType === 'praktikan' && members.length === 0 ? (
              <InfoBanner tone="neutral" message="Tidak ada praktikan terdaftar di kelas ini." />
            ) : transferType === 'asprak' && aspraks.length === 0 ? (
              <InfoBanner tone="neutral" message="Tidak ada asprak bertugas di laboratorium ini." />
            ) : (
              <View style={styles.memberList}>
                {transferType === 'praktikan'
                  ? members.map((m) => {
                      const id = m.uid || m.nim;
                      const isSel = selectedMemberId === id;
                      return (
                        <TouchableOpacity
                          key={id}
                          style={[styles.memberCard, isSel && styles.memberCardSelected]}
                          onPress={() => setSelectedMemberId(id)}
                        >
                          <Text style={[styles.memberName, isSel && styles.memberNameSelected]}>
                            {m.nama}
                          </Text>
                          <Text style={[styles.memberSub, isSel && styles.memberSubSelected]}>
                            NIM: {m.nim}
                          </Text>
                        </TouchableOpacity>
                      );
                    })
                  : aspraks.map((a) => {
                      const id = a.uid || a.nip;
                      const isSel = selectedMemberId === id;
                      return (
                        <TouchableOpacity
                          key={id}
                          style={[styles.memberCard, isSel && styles.memberCardSelected]}
                          onPress={() => setSelectedMemberId(id)}
                        >
                          <Text style={[styles.memberName, isSel && styles.memberNameSelected]}>
                            {a.nama}
                          </Text>
                          <Text style={[styles.memberSub, isSel && styles.memberSubSelected]}>
                            NIP: {a.nip}
                          </Text>
                        </TouchableOpacity>
                      );
                    })}
              </View>
            )}

            {/* Lab Tujuan */}
            <Text style={styles.sectionLabel}>{scopeLabel} Tujuan</Text>
            {targets.length === 0 ? (
              <InfoBanner tone="warning" message={`Tidak ada ${scopeLabel.toLowerCase()} lain yang tersedia sebagai tujuan.`} />
            ) : (
              <View style={styles.chipScroll}>
                {targets.map((lab) => (
                  <TouchableOpacity
                    key={lab.id}
                    style={[
                      styles.choiceCard,
                      toId === lab.id && styles.choiceCardSelected,
                    ]}
                    disabled={submitting}
                    onPress={() => setSelectedToId(lab.id)}
                  >
                    <Text
                      style={[
                        styles.choiceCardTitle,
                        toId === lab.id && styles.choiceCardTextSelected,
                      ]}
                    >
                      {lab.nama}
                    </Text>
                    <Text
                      style={[
                        styles.choiceCardSub,
                        toId === lab.id && styles.choiceCardTextSelected,
                      ]}
                    >
                      {lab.description}
                    </Text>
                  </TouchableOpacity>
                ))}
              </View>
            )}
          </ScrollView>

          {/* Action Footer */}
          <View style={styles.footer}>
            <AppButton
              label="Batal"
              variant="secondary"
              onPress={onClose}
              disabled={submitting}
              style={styles.footerBtn}
            />
            <AppButton
              label="Pindahkan Anggota"
              variant="primary"
              disabled={!fromId || !toId || !selectedMemberId || loadingMembers || submitting}
              loading={submitting}
              onPress={handleTransfer}
              style={styles.footerBtnPrimary}
            />
          </View>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  modalOverlay: {
    flex: 1,
    backgroundColor: Colors.backdrop,
    justifyContent: 'flex-end',
  },
  bottomSheet: {
    backgroundColor: Colors.surface,
    borderTopLeftRadius: Radius.xl,
    borderTopRightRadius: Radius.xl,
    paddingTop: Spacing.sm,
    paddingBottom: Spacing.xl,
    maxHeight: '90%',
    ...Shadow.card,
  },
  header: {
    alignItems: 'center',
    paddingHorizontal: Spacing.lg,
    paddingBottom: Spacing.sm,
  },
  handleBar: {
    width: 36,
    height: 4,
    borderRadius: Radius.pill,
    backgroundColor: Colors.handle,
    marginBottom: Spacing.sm,
  },
  headerTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.xs + 2,
  },
  iconCircle: {
    width: 28,
    height: 28,
    borderRadius: Radius.pill,
    backgroundColor: Colors.primarySoft,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerTitle: {
    fontSize: FontSize.md,
    fontFamily: FontFamily.semibold,
    color: Colors.text,
  },
  headerSubtitle: {
    fontSize: FontSize.xs,
    fontFamily: FontFamily.regular,
    color: Colors.textMuted,
    marginTop: 2,
    textAlign: 'center',
  },
  typeToggleRow: {
    flexDirection: 'row',
    justifyContent: 'center',
    gap: Spacing.sm,
    paddingVertical: Spacing.xs,
  },
  bannerMargin: {
    marginHorizontal: Spacing.lg,
    marginTop: Spacing.xs,
  },
  scrollBody: {
    flexShrink: 1,
  },
  formContent: {
    paddingHorizontal: Spacing.lg,
    paddingVertical: Spacing.sm,
    gap: Spacing.xs + 2,
  },
  sectionLabel: {
    fontSize: FontSize.xs,
    fontFamily: FontFamily.semibold,
    color: Colors.text,
    marginTop: Spacing.xs,
  },
  chipScroll: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: Spacing.xs,
  },
  choiceCard: {
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.xs + 2,
    borderRadius: Radius.md,
    backgroundColor: Colors.neutralSoft,
    borderWidth: 1,
    borderColor: 'transparent',
  },
  choiceCardSelected: {
    backgroundColor: Colors.primary,
    borderColor: Colors.primary,
  },
  choiceCardTitle: {
    fontSize: FontSize.xs,
    fontFamily: FontFamily.semibold,
    color: Colors.text,
  },
  choiceCardSub: {
    fontSize: 10,
    fontFamily: FontFamily.regular,
    color: Colors.textMuted,
  },
  choiceCardTextSelected: {
    color: Colors.textOnDark,
  },
  hintText: {
    fontSize: FontSize.xs,
    fontFamily: FontFamily.regular,
    color: Colors.textMuted,
  },
  memberList: {
    gap: 4,
  },
  memberCard: {
    paddingHorizontal: Spacing.sm + 2,
    paddingVertical: Spacing.xs,
    borderRadius: Radius.sm,
    backgroundColor: Colors.neutralSoft,
  },
  memberCardSelected: {
    backgroundColor: Colors.primarySoft,
    borderWidth: 1,
    borderColor: Colors.primary,
  },
  memberName: {
    fontSize: FontSize.xs,
    fontFamily: FontFamily.medium,
    color: Colors.text,
  },
  memberNameSelected: {
    color: Colors.primary,
    fontFamily: FontFamily.semibold,
  },
  memberSub: {
    fontSize: 10,
    fontFamily: FontFamily.regular,
    color: Colors.textMuted,
  },
  memberSubSelected: {
    color: Colors.primary,
  },
  footer: {
    flexDirection: 'row',
    gap: Spacing.sm,
    paddingHorizontal: Spacing.lg,
    paddingTop: Spacing.md,
  },
  footerBtn: {
    flex: 1,
    minHeight: 44,
  },
  footerBtnPrimary: {
    flex: 2,
    minHeight: 44,
  },
});
