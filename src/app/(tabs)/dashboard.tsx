import { ScreenContainer } from '@/components/ui/ScreenContainer';
import { InfoBanner } from '@/components/ui/InfoBanner';
import { SkeletonCard, SkeletonTile } from '@/components/ui/SkeletonCard';
import { Spacing } from '@/constants/theme';
import { useAuth } from '@/contexts/AuthContext';
import { AslabDashboardView } from '@/features/aslab/AslabDashboardView';
import { useLaboratoryData } from '@/features/maps/useMapsData';
import {
  calculateDashboardMetrics,
  subscribeDashboardFines,
  subscribeDashboardMembers,
  type FineRecord,
  type PeriodFilter,
} from '@/services/aslab/dashboardService';
import { useApp } from '@/store/app-context';
import type { Laboratory } from '@/types/laboratory';
import { Redirect } from 'expo-router';
import { useEffect, useState } from 'react';
import { StyleSheet, View } from 'react-native';

export default function AslabDashboardScreen() {
  const { pengguna } = useAuth();
  const { state } = useApp();
  const labData = useLaboratoryData(true);
  const laboratories = (labData.snapshot?.laboratories ?? []) as Laboratory[];

  const [period, setPeriod] = useState<PeriodFilter>('hari');
  const [finance, setFinance] = useState<{ key: string; items: FineRecord[]; error?: boolean }>();
  const [membership, setMembership] = useState<{
    key: string; items: { id: string; uid: string; classId: string; active: true }[]; error?: boolean;
  }>();
  const [subscriptionVersion, setSubscriptionVersion] = useState(0);
  const [refreshing, setRefreshing] = useState(false);

  const handleRefresh = () => {
    setRefreshing(true);
    labData.retry();
    setSubscriptionVersion((version) => version + 1);
    setTimeout(() => setRefreshing(false), 550);
  };

  const isAslab = pengguna?.role === 'aslab';
  const aslabUid = isAslab ? pengguna.uid : undefined;
  const subscriptionKey = aslabUid ? JSON.stringify([aslabUid, subscriptionVersion]) : undefined;

  useEffect(() => {
    if (!subscriptionKey) return;
    const key = subscriptionKey;
    const stopFines = subscribeDashboardFines((items) => setFinance((current) => ({
      key, items, error: current?.key === key ? current.error : false,
    })), () => setFinance((current) => ({
      key, items: current?.key === key ? current.items : [], error: true,
    })));
    const stopMembers = subscribeDashboardMembers((items) => setMembership({ key, items }),
      () => setMembership({ key, items: [], error: true }));
    return () => {
      stopFines();
      stopMembers();
    };
  }, [subscriptionKey]);

  if (!pengguna) return null;
  if (!isAslab) {
    return <Redirect href="/jadwal" />;
  }

  const metrics = calculateDashboardMetrics({
    laboratories,
    sessions: state.sesi ?? [],
    schedules: state.jadwal ?? [],
    classes: state.kelas,
    classMembers: membership?.key === subscriptionKey ? membership?.items ?? [] : [],
    fines: finance?.key === subscriptionKey ? finance?.items ?? [] : [],
    filter: period,
  });

  const isLoading = labData.snapshot === undefined && !labData.error;

  return (
    <ScreenContainer
      variant="gradient"
      hasTabBar={true}
      onRefresh={handleRefresh}
      refreshing={refreshing}
    >
      {finance?.key === subscriptionKey && finance?.error ? (
        <InfoBanner tone="warning" message="Data denda belum dapat diperbarui. Angka yang tampil mungkin belum lengkap. Tarik untuk memuat ulang." />
      ) : null}
      {isLoading ? (
        <View style={styles.skeletonWrap}>
          <View style={styles.skeletonGrid}>
            <SkeletonTile />
            <SkeletonTile />
            <SkeletonTile />
            <SkeletonTile />
          </View>
          <SkeletonCard />
          <SkeletonCard />
        </View>
      ) : (
        <AslabDashboardView
          actor={pengguna}
          metrics={metrics}
          period={period}
          onChangePeriod={setPeriod}
          memberError={membership?.key === subscriptionKey && membership?.error}
        />
      )}
    </ScreenContainer>
  );
}

const styles = StyleSheet.create({
  skeletonWrap: {
    gap: Spacing.md,
  },
  skeletonGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: Spacing.sm,
  },
});
