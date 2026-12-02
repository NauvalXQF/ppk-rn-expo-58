import * as Haptics from 'expo-haptics';
import { LinearGradient } from 'expo-linear-gradient';
import { Redirect } from 'expo-router';
import { useEffect, useRef, useState, type ComponentRef } from 'react';
import {
  ActivityIndicator,
  Animated,
  Image,
  KeyboardAvoidingView,
  LayoutAnimation,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { AppButton } from '@/components/ui/AppButton';
import { AppCard } from '@/components/ui/AppCard';
import { FormField } from '@/components/ui/FormField';
import { InfoBanner } from '@/components/ui/InfoBanner';
import { isFirebaseConfigured } from '@/config/firebase';
import {
  Colors,
  FontFamily,
  FontSize,
  Gradients,
  Radius,
  Spacing,
} from '@/constants/theme';
import { useAuth } from '@/contexts/AuthContext';
import { useKeyboardHeight } from '@/hooks/useKeyboardHeight';
import { kirimResetPassword, pesanErrorAuth } from '@/services/authService';

type Mode = 'masuk' | 'daftar';
const RESET_NOTICE = 'Jika akun dapat direset, tautan akan dikirim ke email tersebut. Periksa juga folder spam.';

export default function IndexRoute() {
  const { status, pengguna, error: authError, masuk, daftar, retryProfile } = useAuth();

  const [mode, setMode] = useState<Mode>('masuk');
  const [nama, setNama] = useState('');
  const [nim, setNim] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [forgotNotice, setForgotNotice] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [segmentWidth, setSegmentWidth] = useState(0);
  const [segmentX] = useState(() => new Animated.Value(0));
  const [formOpacity] = useState(() => new Animated.Value(1));
  const [formShiftY] = useState(() => new Animated.Value(0));
  const hasPositionedSegmentRef = useRef(false);
  const scrollRef = useRef<ComponentRef<typeof ScrollView>>(null);
  const scrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const keyboardHeight = useKeyboardHeight();

  const segmentSlotWidth = segmentWidth > 8 ? (segmentWidth - 8) / 2 : 0;

  useEffect(() => {
    if (segmentSlotWidth <= 0) return;
    const targetX = mode === 'masuk' ? 0 : segmentSlotWidth;
    if (!hasPositionedSegmentRef.current) {
      segmentX.setValue(targetX);
      hasPositionedSegmentRef.current = true;
      return;
    }
    Animated.spring(segmentX, {
      toValue: targetX,
      damping: 20,
      stiffness: 250,
      mass: 0.8,
      useNativeDriver: true,
    }).start();
  }, [mode, segmentSlotWidth, segmentX]);

  useEffect(() => {
    return () => {
      if (scrollTimerRef.current) clearTimeout(scrollTimerRef.current);
    };
  }, []);

  const scrollInputIntoView = () => {
    if (scrollTimerRef.current) clearTimeout(scrollTimerRef.current);
    scrollTimerRef.current = setTimeout(() => {
      scrollRef.current?.scrollToEnd({ animated: true });
    }, 140);
  };

  if (status === 'memuat') {
    return (
      <LinearGradient colors={Gradients.screen} style={styles.loading}>
        <ActivityIndicator color={Colors.primary} size="large" />
        <Text style={styles.loadingText}>Memeriksa sesi login...</Text>
      </LinearGradient>
    );
  }

  // Sesi masih aktif: halaman login dilewati.
  if (status === 'masuk') {
    return <Redirect href={pengguna?.role === 'aslab' ? '/dashboard' : '/jadwal'} />;
  }

  const gantiMode = (berikutnya: Mode) => {
    if (berikutnya === mode) return;
    if (Platform.OS !== 'web') {
      Haptics.selectionAsync().catch(() => {});
      LayoutAnimation.configureNext({
        duration: 240,
        create: {
          type: LayoutAnimation.Types.easeInEaseOut,
          property: LayoutAnimation.Properties.opacity,
        },
        update: {
          type: LayoutAnimation.Types.spring,
          springDamping: 0.85,
        },
        delete: {
          type: LayoutAnimation.Types.easeInEaseOut,
          property: LayoutAnimation.Properties.opacity,
        },
      });
    }
    setMode(berikutnya);
    setError(null);
    setForgotNotice(null);
    formOpacity.setValue(0.45);
    formShiftY.setValue(berikutnya === 'daftar' ? 8 : -8);
    Animated.parallel([
      Animated.timing(formOpacity, {
        toValue: 1,
        duration: 220,
        useNativeDriver: true,
      }),
      Animated.spring(formShiftY, {
        toValue: 0,
        damping: 20,
        stiffness: 240,
        useNativeDriver: true,
      }),
    ]).start();
  };

  const handlePasswordReset = async () => {
    setError(null);
    setForgotNotice(null);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      setError('Masukkan email akun untuk mengatur ulang password.');
      return;
    }

    setLoading(true);
    try {
      await kirimResetPassword(email);
      setForgotNotice(RESET_NOTICE);
    } catch (err) {
      const code = typeof err === 'object' && err && 'code' in err ? err.code : null;
      if (code === 'auth/user-not-found' || code === 'auth/user-disabled') {
        setForgotNotice(RESET_NOTICE);
      } else {
        setError('Permintaan reset belum berhasil. Coba lagi nanti.');
      }
    } finally {
      setLoading(false);
    }
  };

  const handleSubmit = async () => {
    setError(null);

    if (mode === 'daftar' && nama.trim().length < 2) {
      setError('Nama minimal 2 karakter.');
      return;
    }
    if (!email.includes('@')) {
      setError('Format email tidak valid.');
      return;
    }
    if (password.length < 6) {
      setError('Password minimal 6 karakter.');
      return;
    }
    if (mode === 'daftar' && password !== confirmPassword) {
      setError('Konfirmasi password tidak cocok.');
      return;
    }

    setLoading(true);
    try {
      if (mode === 'daftar') {
        await daftar({ nama, nim: nim.trim() || undefined, email, password });
      } else {
        await masuk({ email, password });
      }
    } catch (err) {
      setError(pesanErrorAuth(err));
    } finally {
      setLoading(false);
    }
  };

  return (
    <LinearGradient
      colors={Gradients.screen}
      start={{ x: 0.1, y: 0 }}
      end={{ x: 0.9, y: 1 }}
      style={styles.flex}
    >
      {/* Dekorasi latar lembut sesuai Screen/Login di FigCraft */}
      <View pointerEvents="none" style={styles.decoTopRight}>
        <View style={[styles.decoPetal, { transform: [{ rotate: '0deg' }] }]} />
        <View style={[styles.decoPetal, { transform: [{ rotate: '60deg' }] }]} />
        <View style={[styles.decoPetal, { transform: [{ rotate: '120deg' }] }]} />
      </View>

      <SafeAreaView style={styles.flex} edges={['top', 'left', 'right']}>
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          style={styles.flex}
        >
          <ScrollView
            ref={scrollRef}
            contentContainerStyle={[
              styles.scrollContent,
              keyboardHeight > 0 && {
                justifyContent: 'flex-start',
                paddingBottom: keyboardHeight + Spacing.xl,
              },
            ]}
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}
          >
            <View style={styles.container}>
              <View style={styles.header}>
                <Image
                  source={require('../../assets/images/app-logo.png')}
                  style={styles.logoImage}
                  resizeMode="contain"
                  accessibilityLabel="Logo Presensi Praktikum"
                />
                <Text style={styles.title}>Prakly</Text>
                <Text style={styles.subtitle}>
                  Masuk untuk mengelola jadwal, presensi GPS, dan rekap
                  kehadiran praktikum.
                </Text>
              </View>

              {!isFirebaseConfigured ? (
                <InfoBanner
                  message="Firebase belum dikonfigurasi"
                  description="Salin .env.example menjadi .env lalu jalankan ulang aplikasi."
                  tone="warning"
                />
              ) : null}

              <AppCard style={styles.card}>
                <View
                  style={styles.segmentWrap}
                  onLayout={(event) => {
                    const next = event.nativeEvent.layout.width;
                    if (next > 0 && Math.abs(next - segmentWidth) > 0.5) {
                      setSegmentWidth(next);
                    }
                  }}
                >
                  {segmentSlotWidth > 0 ? (
                    <Animated.View
                      pointerEvents="none"
                      style={[
                        styles.segmentSlidingPill,
                        {
                          width: segmentSlotWidth,
                          transform: [{ translateX: segmentX }],
                        },
                      ]}
                    />
                  ) : null}
                  <Pressable
                    onPress={() => gantiMode('masuk')}
                    style={[
                      styles.segmentItem,
                      mode === 'masuk' &&
                        segmentSlotWidth <= 0 &&
                        styles.segmentActive,
                    ]}
                  >
                    <Text
                      style={[
                        styles.segmentText,
                        mode === 'masuk' && styles.segmentTextActive,
                      ]}
                    >
                      Masuk
                    </Text>
                  </Pressable>
                  <Pressable
                    onPress={() => gantiMode('daftar')}
                    style={[
                      styles.segmentItem,
                      mode === 'daftar' &&
                        segmentSlotWidth <= 0 &&
                        styles.segmentActive,
                    ]}
                  >
                    <Text
                      style={[
                        styles.segmentText,
                        mode === 'daftar' && styles.segmentTextActive,
                      ]}
                    >
                      Daftar
                    </Text>
                  </Pressable>
                </View>

                <Animated.View
                  style={[
                    styles.formBody,
                    {
                      opacity: formOpacity,
                      transform: [{ translateY: formShiftY }],
                    },
                  ]}
                >
                  {mode === 'daftar' ? (
                    <>
                      <FormField
                        label="Nama Lengkap"
                        required
                        value={nama}
                        onChangeText={setNama}
                        placeholder="Contoh: Budi Santoso"
                        autoCapitalize="words"
                      />
                      <FormField
                        label="NIM (Opsional)"
                        value={nim}
                        onChangeText={setNim}
                        placeholder="Contoh: 24060122140001"
                        autoCapitalize="none"
                      />
                    </>
                  ) : null}

                  <FormField
                    label="Email"
                    required
                    value={email}
                    onChangeText={setEmail}
                    placeholder="nama@kampus.ac.id"
                    keyboardType="email-address"
                    autoCapitalize="none"
                    autoCorrect={false}
                    onFocus={scrollInputIntoView}
                  />

                  <FormField
                    label="Password"
                    required
                    value={password}
                    onChangeText={setPassword}
                    placeholder="Minimal 6 karakter"
                    secureTextEntry={!showPassword}
                    autoCapitalize="none"
                    onFocus={scrollInputIntoView}
                    rightAccessory={
                      Platform.OS !== 'web' ? (
                        <Pressable
                          onPress={() => setShowPassword((prev) => !prev)}
                          hitSlop={8}
                          accessibilityRole="button"
                          accessibilityLabel={
                            showPassword ? 'Sembunyikan password' : 'Tampilkan password'
                          }
                          style={styles.togglePassBtn}
                        >
                          <Text style={styles.togglePassText}>
                            {showPassword ? 'Sembunyikan' : 'Tampilkan'}
                          </Text>
                        </Pressable>
                      ) : undefined
                    }
                  />

                  {mode === 'daftar' ? (
                    <FormField
                      label="Konfirmasi Password"
                      required
                      value={confirmPassword}
                      onChangeText={setConfirmPassword}
                      placeholder="Ulangi password"
                      secureTextEntry={!showPassword}
                      autoCapitalize="none"
                      onFocus={scrollInputIntoView}
                    />
                  ) : null}

                  {mode === 'masuk' ? (
                    <View style={styles.forgotRow}>
                      <Pressable
                        onPress={handlePasswordReset}
                        disabled={loading}
                        hitSlop={8}
                      >
                        <Text style={styles.forgotText}>Lupa password?</Text>
                      </Pressable>
                    </View>
                  ) : null}

                  {forgotNotice && mode === 'masuk' ? (
                    <InfoBanner
                      tone="info"
                      message={forgotNotice}
                    />
                  ) : null}

                  {error ? <InfoBanner message={error} tone="danger" /> : null}
                  {!error && authError ? (
                    <View style={styles.retryBox}>
                      <InfoBanner message={authError} tone="danger" />
                      <AppButton
                        label="Coba Muat Ulang Profil"
                        variant="secondary"
                        size="sm"
                        onPress={() => void retryProfile()}
                      />
                    </View>
                  ) : null}

                  <AppButton
                    label={mode === 'daftar' ? 'Buat Akun Praktikan' : 'Masuk'}
                    onPress={handleSubmit}
                    loading={loading}
                    disabled={!isFirebaseConfigured}
                  />
                </Animated.View>
              </AppCard>

              <Text style={styles.helper}>
                Registrasi mandiri membuat akun praktikan. Akun asisten
                disiapkan pengampu.
              </Text>
            </View>
          </ScrollView>
        </KeyboardAvoidingView>
      </SafeAreaView>
    </LinearGradient>
  );
}

const styles = StyleSheet.create({
  flex: {
    flex: 1,
  },
  scrollContent: {
    flexGrow: 1,
    justifyContent: 'center',
    paddingHorizontal: Spacing.md + 4,
    paddingVertical: Spacing.lg,
  },
  container: {
    width: '100%',
    maxWidth: 440,
    alignSelf: 'center',
    gap: Spacing.md + 4,
  },
  loading: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: Spacing.sm,
  },
  loadingText: {
    fontSize: FontSize.sm,
    fontFamily: FontFamily.regular,
    color: Colors.textMuted,
  },
  togglePassBtn: {
    paddingHorizontal: 8,
    paddingVertical: 6,
  },
  retryBox: {
    gap: Spacing.xs,
  },
  togglePassText: {
    fontSize: FontSize.xs,
    fontFamily: FontFamily.medium,
    color: Colors.textMuted,
  },
  forgotRow: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    marginTop: -6,
  },
  forgotText: {
    fontSize: FontSize.xs,
    fontFamily: FontFamily.medium,
    color: Colors.accentBlue,
  },
  decoTopRight: {
    position: 'absolute',
    top: 72,
    right: -28,
    width: 136,
    height: 136,
    alignItems: 'center',
    justifyContent: 'center',
    opacity: 0.35,
  },
  decoPetal: {
    position: 'absolute',
    width: 48,
    height: 130,
    borderRadius: Radius.pill,
    backgroundColor: Colors.surface,
  },
  header: {
    alignItems: 'center',
    gap: Spacing.xs + 2,
  },
  logoImage: {
    width: 72,
    height: 72,
    borderRadius: Radius.lg,
    marginBottom: Spacing.xs,
  },
  title: {
    fontSize: FontSize.xl,
    fontFamily: FontFamily.medium,
    color: Colors.text,
  },
  subtitle: {
    fontSize: FontSize.sm,
    fontFamily: FontFamily.regular,
    lineHeight: 20,
    textAlign: 'center',
    color: Colors.textMuted,
    maxWidth: 320,
  },
  card: {
    gap: Spacing.md,
    padding: Spacing.lg,
  },
  segmentWrap: {
    flexDirection: 'row',
    position: 'relative',
    backgroundColor: Colors.glassStrong,
    borderRadius: Radius.pill,
    padding: 4,
    borderWidth: 1,
    borderColor: Colors.glassBorder,
  },
  segmentSlidingPill: {
    position: 'absolute',
    top: 4,
    left: 4,
    height: 40,
    borderRadius: Radius.pill,
    backgroundColor: Colors.primary,
  },
  formBody: {
    gap: Spacing.md,
  },
  segmentItem: {
    flex: 1,
    height: 40,
    borderRadius: Radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  segmentActive: {
    backgroundColor: Colors.primary,
  },
  segmentText: {
    fontSize: FontSize.sm,
    fontFamily: FontFamily.medium,
    color: Colors.textMuted,
  },
  segmentTextActive: {
    color: Colors.textOnDark,
  },
  helper: {
    fontSize: FontSize.xs,
    fontFamily: FontFamily.regular,
    lineHeight: 17,
    textAlign: 'center',
    color: Colors.textMuted,
  },
});
