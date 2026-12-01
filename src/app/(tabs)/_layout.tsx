import React, { useEffect, useRef, useState } from 'react';
import {
  Animated,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { Redirect, Tabs } from 'expo-router';
import { BlurView } from 'expo-blur';
import { GlassView, isLiquidGlassAvailable } from 'expo-glass-effect';
import { LinearGradient } from 'expo-linear-gradient';
import * as Haptics from 'expo-haptics';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { AppIcon, type AppIconName } from '@/components/ui/AppIcon';
import { useAuth } from '@/contexts/AuthContext';
import { Colors, FontFamily, Radius, Shadow } from '@/constants/theme';

const PILL_HORIZONTAL_PADDING = 6;
const LIQUID_GLASS_IOS =
  Platform.OS === 'ios' &&
  typeof isLiquidGlassAvailable === 'function' &&
  isLiquidGlassAvailable();

const TAB_ICONS: Record<string, AppIconName> = {
  dashboard: 'bar-chart-2',
  'kelola-lab': 'layers',
  jadwal: 'calendar',
  peta: 'map-pin',
  kehadiran: 'grid',
  denda: 'credit-card',
  rekap: 'grid',
  izin: 'file-text',
  profil: 'user',
};

const TAB_LABELS: Record<string, string> = {
  dashboard: 'Dashboard',
  'kelola-lab': 'Kelola Lab',
  jadwal: 'Jadwal',
  peta: 'Peta',
  kehadiran: 'Kehadiran',
  denda: 'Denda',
  rekap: 'Rekap',
  izin: 'Izin',
  profil: 'Profil',
};

interface TabBarProps {
  hideIzinTab: boolean;
  state: {
    index: number;
    routes: { key: string; name: string }[];
  };
  descriptors: Record<string, { options?: { title?: string; href?: string | null } }>;
  emitter: {
    emit: (event: {
      type: 'tabPress';
      target: string;
      canPreventDefault: true;
    }) => { defaultPrevented: boolean };
  };
  navigateToTab: (routeKey: string) => void;
}

function FloatingPillTabBar({
  hideIzinTab,
  state,
  descriptors,
  emitter,
  navigateToTab,
}: TabBarProps) {
  const insets = useSafeAreaInsets();
  const [pillWidth, setPillWidth] = useState(0);
  const [indicatorX] = useState(() => new Animated.Value(0));
  const [indicatorScaleX] = useState(() => new Animated.Value(1));
  const [indicatorScaleY] = useState(() => new Animated.Value(1));
  const hasPositionedRef = useRef(false);

  const visibleRoutes = state.routes.filter((route) => {
    const opts = descriptors[route.key]?.options;
    if (opts && opts.href === null) return false;
    if (hideIzinTab && route.name === 'izin') return false;
    return route.name in TAB_ICONS;
  });

  const activeRouteKey = state.routes[state.index]?.key;
  const activeVisibleIndex = visibleRoutes.findIndex(
    (route) => route.key === activeRouteKey,
  );
  const tabCount = Math.max(visibleRoutes.length, 1);
  const slotWidth =
    pillWidth > PILL_HORIZONTAL_PADDING * 2
      ? (pillWidth - PILL_HORIZONTAL_PADDING * 2) / tabCount
      : 0;

  useEffect(() => {
    if (slotWidth <= 0 || activeVisibleIndex < 0) return;
    const targetX = activeVisibleIndex * slotWidth;

    if (!hasPositionedRef.current) {
      indicatorX.setValue(targetX);
      hasPositionedRef.current = true;
      return;
    }

    Animated.parallel([
      Animated.spring(indicatorX, {
        toValue: targetX,
        damping: 19,
        stiffness: 230,
        mass: 0.85,
        useNativeDriver: true,
      }),
      Animated.sequence([
        Animated.parallel([
          Animated.timing(indicatorScaleX, {
            toValue: 1.08,
            duration: 90,
            useNativeDriver: true,
          }),
          Animated.timing(indicatorScaleY, {
            toValue: 0.95,
            duration: 90,
            useNativeDriver: true,
          }),
        ]),
        Animated.parallel([
          Animated.spring(indicatorScaleX, {
            toValue: 1,
            damping: 14,
            stiffness: 240,
            useNativeDriver: true,
          }),
          Animated.spring(indicatorScaleY, {
            toValue: 1,
            damping: 14,
            stiffness: 240,
            useNativeDriver: true,
          }),
        ]),
      ]),
    ]).start();
  }, [activeVisibleIndex, indicatorScaleX, indicatorScaleY, indicatorX, slotWidth]);

  return (
    <View
      pointerEvents="box-none"
      style={[
        styles.wrapper,
        { bottom: Math.max(insets.bottom, 16) },
      ]}
    >
      <View style={styles.glassHalo}>
        <View
          style={styles.pill}
          onLayout={(event) => {
            const nextWidth = event.nativeEvent.layout.width;
            if (nextWidth > 0 && Math.abs(nextWidth - pillWidth) > 0.5) {
              setPillWidth(nextWidth);
            }
          }}
        >
          <View pointerEvents="none" style={StyleSheet.absoluteFill}>
            {LIQUID_GLASS_IOS ? (
              <GlassView
                glassEffectStyle="regular"
                isInteractive
                style={StyleSheet.absoluteFill}
              />
            ) : Platform.OS === 'ios' ? (
              <BlurView
                intensity={55}
                tint="systemChromeMaterialLight"
                style={StyleSheet.absoluteFill}
              />
            ) : null}

            <LinearGradient
              colors={
                Platform.OS === 'android'
                  ? [
                      'rgba(255, 255, 255, 0.96)',
                      'rgba(239, 245, 253, 0.88)',
                      'rgba(247, 243, 252, 0.94)',
                    ]
                  : [
                      'rgba(255, 255, 255, 0.55)',
                      'rgba(255, 255, 255, 0.14)',
                      'rgba(255, 255, 255, 0.34)',
                    ]
              }
              start={{ x: 0.15, y: 0 }}
              end={{ x: 0.85, y: 1 }}
              style={StyleSheet.absoluteFill}
            />

            <View style={styles.specularInnerBorder} />

            {slotWidth > 0 && activeVisibleIndex >= 0 ? (
              <Animated.View
                style={[
                  styles.slidingIndicator,
                  {
                    width: slotWidth,
                    transform: [
                      { translateX: indicatorX },
                      { scaleX: indicatorScaleX },
                      { scaleY: indicatorScaleY },
                    ],
                  },
                ]}
              >
                <LinearGradient
                  colors={[
                    'rgba(255, 255, 255, 0.24)',
                    'rgba(255, 255, 255, 0.04)',
                    'rgba(0, 0, 0, 0.14)',
                  ]}
                  start={{ x: 0.5, y: 0 }}
                  end={{ x: 0.5, y: 1 }}
                  style={StyleSheet.absoluteFill}
                />
              </Animated.View>
            ) : null}
          </View>

          {visibleRoutes.map((route) => {
            const routeIndex = state.routes.findIndex((r) => r.key === route.key);
            const isFocused = state.index === routeIndex;
            const options = descriptors[route.key]?.options;
            const iconName = TAB_ICONS[route.name] ?? 'grid';

            const onPress = () => {
              if (Platform.OS !== 'web') {
                Haptics.selectionAsync().catch(() => {});
              }
              const event = emitter.emit({
                type: 'tabPress',
                target: route.key,
                canPreventDefault: true,
              });
              if (!isFocused && !event.defaultPrevented) {
                navigateToTab(route.key);
              }
            };

            return (
              <Pressable
                key={route.key}
                accessibilityRole="button"
                accessibilityState={isFocused ? { selected: true } : {}}
                accessibilityLabel={options?.title ?? route.name}
                onPress={onPress}
                style={({ pressed }) => [
                  styles.tabItem,
                  isFocused && slotWidth <= 0 && styles.tabItemActiveFallback,
                  pressed && styles.tabItemPressed,
                ]}
              >
                <AppIcon
                  name={iconName}
                  size={19}
                  color={isFocused ? Colors.textOnDark : Colors.text}
                />
                <Text
                  numberOfLines={1}
                  adjustsFontSizeToFit
                  minimumFontScale={0.8}
                  style={[
                    styles.tabLabel,
                    isFocused && styles.tabLabelActive,
                  ]}
                >
                  {options?.title ?? TAB_LABELS[route.name] ?? route.name}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>
    </View>
  );
}

export default function TabsLayout() {
  const { status, pengguna } = useAuth();

  if (status === 'memuat') {
    return null;
  }

  if (status !== 'masuk') {
    return <Redirect href="/" />;
  }

  const role = pengguna?.role;
  const isAslab = role === 'aslab';
  const isAsprak = role === 'asprak' || role === 'asisten';
  const isPraktikan = role === 'praktikan';

  return (
    <Tabs
      tabBar={(props) => <FloatingPillTabBar {...props} hideIzinTab={isPraktikan} />}
      screenOptions={{
        headerShown: false,
        animation: 'shift',
      }}
    >
      <Tabs.Screen
        name="dashboard"
        options={{
          title: 'Dashboard',
          href: isAslab ? undefined : null,
        }}
      />
      <Tabs.Screen
        name="kelola-lab"
        options={{
          title: 'Kelola Lab',
          href: isAslab ? undefined : null,
        }}
      />
      <Tabs.Screen
        name="jadwal"
        options={{
          title: isAsprak ? 'Sesi' : 'Jadwal',
        }}
      />
      <Tabs.Screen name="peta" options={{ title: 'Peta' }} />
      <Tabs.Screen
        name="kehadiran"
        options={{
          title: 'Kehadiran',
          href: isPraktikan ? undefined : null,
        }}
      />
      <Tabs.Screen
        name="denda"
        options={{
          title: 'Denda',
          href: isPraktikan ? undefined : null,
        }}
      />
      <Tabs.Screen
        name="rekap"
        options={{
          title: 'Rekap',
          href: isAsprak ? undefined : null,
        }}
      />
      <Tabs.Screen
        name="izin"
        options={{
          title: 'Izin',
          href: isAslab ? null : undefined,
        }}
      />
      <Tabs.Screen name="profil" options={{ title: 'Profil' }} />
    </Tabs>
  );
}

const styles = StyleSheet.create({
  wrapper: {
    position: 'absolute',
    left: 0,
    right: 0,
    alignItems: 'center',
    paddingHorizontal: 12,
  },
  glassHalo: {
    width: '100%',
    maxWidth: 356,
    borderRadius: Radius.pill,
    borderWidth: 1,
    borderColor: 'rgba(130, 152, 184, 0.24)',
    backgroundColor: Platform.OS === 'android' ? Colors.surface : 'transparent',
    ...Shadow.floating,
  },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    width: '100%',
    height: 66,
    paddingHorizontal: PILL_HORIZONTAL_PADDING,
    borderRadius: Radius.pill,
    backgroundColor:
      Platform.OS === 'android'
        ? Colors.surface
        : LIQUID_GLASS_IOS
          ? 'transparent'
          : Colors.glassStrong,
    overflow: 'hidden',
  },
  specularInnerBorder: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    borderRadius: Radius.pill,
    borderWidth: 1.25,
    borderColor: 'rgba(255, 255, 255, 0.90)',
  },
  slidingIndicator: {
    position: 'absolute',
    top: 7,
    left: PILL_HORIZONTAL_PADDING,
    height: 52,
    borderRadius: 26,
    backgroundColor: Colors.primary,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.24)',
    overflow: 'hidden',
  },
  tabItem: {
    flex: 1,
    minWidth: 0,
    height: 52,
    borderRadius: 26,
    paddingHorizontal: 4,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 2,
  },
  tabItemActiveFallback: {
    backgroundColor: Colors.primary,
  },
  tabItemPressed: {
    transform: [{ scale: 0.95 }],
  },
  tabLabel: {
    fontSize: 10,
    lineHeight: 12,
    fontFamily: FontFamily.medium,
    color: Colors.textMuted,
  },
  tabLabelActive: {
    color: Colors.textOnDark,
  },
});
