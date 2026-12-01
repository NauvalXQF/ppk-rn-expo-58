import React from 'react';
import { Redirect, useLocalSearchParams } from 'expo-router';

import { useAuth } from '@/contexts/AuthContext';
import { GeoAttendanceScreen } from '@/features/presensi/GeoAttendanceScreen';
import { useApp } from '@/store/app-context';

export default function PresensiRoute() {
  const { sesiId } = useLocalSearchParams<{ sesiId: string }>();
  const { status } = useAuth();
  const { state } = useApp();

  if (status === 'memuat') {
    return null;
  }

  if (status !== 'masuk') {
    return <Redirect href="/" />;
  }

  if (!state.currentUser) {
    return null;
  }

  return <GeoAttendanceScreen sesiId={sesiId ?? ''} />;
}
