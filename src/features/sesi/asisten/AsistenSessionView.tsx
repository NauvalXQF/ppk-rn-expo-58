import React, { useRef, useState } from 'react';
import { View, StyleSheet } from 'react-native';
import type { DetailSesi } from '@/types/models';
import { useApp } from '@/store/app-context';
import { selectRekapSesiDetail } from '@/store/selectors';
import { Spacing } from '@/constants/theme';
import { ConfirmSheet } from '@/components/ui/ConfirmSheet';
import { InfoBanner } from '@/components/ui/InfoBanner';
import { SessionControlCard } from './SessionControlCard';
import { RekapSummary } from '@/features/rekap/RekapSummary';

export interface AsistenSessionViewProps {
  detail: DetailSesi;
}

export function AsistenSessionView({ detail }: AsistenSessionViewProps) {
  const { state, bukaSesi, tutupSesi, error } = useApp();
  const changingStatus = useRef(false);
  const [mutationError, setMutationError] = useState<string>();
  const [notificationUnconfirmed, setNotificationUnconfirmed] = useState(false);
  const [bukaSheetVisible, setBukaSheetVisible] = useState(false);
  const [tutupSheetVisible, setTutupSheetVisible] = useState(false);
  const rekapDetail = selectRekapSesiDetail(state, detail.sesi.id);

  const changeStatus = async (open: boolean) => {
    if (changingStatus.current) return;
    changingStatus.current = true;
    setMutationError(undefined);
    setNotificationUnconfirmed(false);
    setBukaSheetVisible(false);
    setTutupSheetVisible(false);
    try {
      if (open) {
        const result = await bukaSesi(detail.sesi.id);
        setNotificationUnconfirmed(result.notificationUnconfirmed);
      } else {
        await tutupSesi(detail.sesi.id);
      }
    } catch (cause) {
      setMutationError(cause instanceof Error ? cause.message : 'Status sesi belum dapat disimpan.');
    } finally {
      changingStatus.current = false;
    }
  };

  return (
    <View style={styles.container}>
      {mutationError || error ? <InfoBanner tone="danger" message={mutationError || error || ''} /> : null}
      {notificationUnconfirmed ? <InfoBanner tone="warning" message="Sesi dibuka. Notifikasi belum terkonfirmasi." /> : null}

      <SessionControlCard
        status={detail.sesi.status}
        onBukaSesi={() => setBukaSheetVisible(true)}
        onTutupSesi={() => setTutupSheetVisible(true)}
      />

      <View style={styles.rekapSection}>
        <RekapSummary rekap={detail.rekap} rekapDetail={rekapDetail} />
      </View>

      <ConfirmSheet
        visible={bukaSheetVisible}
        title="Buka sesi sekarang?"
        description="Praktikan dapat melakukan presensi setelah sesi dibuka."
        confirmLabel="Ya, Buka Sesi"
        cancelLabel="Batal"
        tone="primary"
        onConfirm={() => void changeStatus(true)}
        onClose={() => setBukaSheetVisible(false)}
      />

      <ConfirmSheet
        visible={tutupSheetVisible}
        title="Tutup sesi?"
        description="Praktikan tidak dapat melakukan presensi lagi setelah sesi ditutup."
        confirmLabel="Ya, Tutup Sesi"
        cancelLabel="Batal"
        tone="danger"
        onConfirm={() => void changeStatus(false)}
        onClose={() => setTutupSheetVisible(false)}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    gap: Spacing.lg,
  },
  rekapSection: {
    marginTop: Spacing.xs,
  },
});

