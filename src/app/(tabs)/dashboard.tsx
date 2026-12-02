import { ScreenContainer } from '@/components/ui/ScreenContainer';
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
  const [fines, setFines] = useState<FineRecord[]>([]);
  const [members, setMembers] = useState<{ uid: string; classId: string; active: true }[]>([]);
  const [memberError, setMemberError] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const handleRefresh = () => {
    setRefreshing(true);
    labData.retry();
    setTimeout(() => setRefreshing(false), 550);
  };

  const isAslab = pengguna?.role === 'aslab';

  useEffect(() => {
    if (!isAslab) return;
    const stopFines = subscribeDashboardFines(setFines, () => setFines([]));
    const stopMembers = subscribeDashboardMembers((items) => {
      setMembers(items);
      setMemberError(false);
    }, () => setMemberError(true));
    return () => {
      stopFines();
      stopMembers();
      setMembers([]);
    };
  }, [isAslab]);

  if (!pengguna) return null;
  if (!isAslab) {
    return <Redirect href="/jadwal" />;
  }

  const metrics = calculateDashboardMetrics({
    laboratories,
    sessions: state.sesi ?? [],
    schedules: state.jadwal ?? [],
    classes: state.kelas,
    classMembers: members,
    fines,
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
          memberError={memberError}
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
