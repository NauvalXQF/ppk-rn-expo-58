import React from 'react';
import { Redirect, useLocalSearchParams } from 'expo-router';

import { useAuth } from '@/contexts/AuthContext';
import { SessionDetailScreen } from '@/features/sesi/SessionDetailScreen';
import { useApp } from '@/store/app-context';

export default function SessionDetailRoute() {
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

  return <SessionDetailScreen sesiId={sesiId} />;
}
