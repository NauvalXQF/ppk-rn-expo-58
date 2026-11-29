import { ScreenContainer } from '@/components/ui/ScreenContainer';
import { SkeletonCard, SkeletonTile } from '@/components/ui/SkeletonCard';
import { Spacing } from '@/constants/theme';
import { useAuth } from '@/contexts/AuthContext';
import { AslabDashboardView } from '@/features/aslab/AslabDashboardView';
import { useLaboratoryData } from '@/features/maps/useMapsData';
import {
  calculateDashboardMetrics,
  subscribeDashboardFines,
  type FineRecord,
  type PeriodFilter,
} from '@/services/aslab/dashboardService';
import { useApp } from '@/store/app-context';
import type { Laboratory } from '@/types/laboratory';
import type { Praktikan } from '@/types/models';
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

  const isAslab = pengguna?.role === 'aslab';

  useEffect(() => {
    if (!isAslab) return;
    return subscribeDashboardFines(setFines, () => setFines([]));
  }, [isAslab]);

  if (!pengguna) return null;
  if (!isAslab) {
    return <Redirect href="/jadwal" />;
  }

  const labIdByClassId = new Map(
    state.kelas.map((k) => [k.id, (k as { labId?: string }).labId ?? k.id]),
  );

  const classMembers = (state.pengguna ?? [])
    .filter((u): u is Praktikan => u.peran === 'praktikan')
    .flatMap((p) => {
      const ids = p.kelasIds && p.kelasIds.length > 0 ? p.kelasIds : [p.kelasId];
      return ids.map((classId) => ({
        classId: labIdByClassId.get(classId) ?? classId,
        active: true,
      }));
    });

  const metrics = calculateDashboardMetrics({
    laboratories,
    sessions: state.sesi ?? [],
    schedules: state.jadwal ?? [],
    classMembers,
    fines,
    filter: period,
  });

  const isLoading = labData.snapshot === undefined && !labData.error;

  return (
    <ScreenContainer variant="gradient" hasTabBar={true}>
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
