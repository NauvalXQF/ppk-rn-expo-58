import React, { useEffect, useState, type ReactNode } from 'react';
import {
  Animated,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { Colors } from '@/constants/theme';
import { useKeyboardHeight } from '@/hooks/useKeyboardHeight';

interface AnimatedSheetModalProps {
  visible: boolean;
  onRequestClose: () => void;
  onBackdropPress?: () => void;
  children: ReactNode;
  sheetStyle?: StyleProp<ViewStyle>;
  fullScreen?: boolean;
  avoidKeyboard?: boolean;
}

/**
 * Bottom sheet modal dengan animasi terpisah: backdrop fade-in halus
 * dan panel sheet meluncur naik dengan pegas (spring) yang organik.
 */
export function AnimatedSheetModal({
  visible,
  onRequestClose,
  onBackdropPress,
  children,
  sheetStyle,
  fullScreen = false,
  avoidKeyboard = false,
}: AnimatedSheetModalProps) {
  const [backdropOpacity] = useState(() => new Animated.Value(0));
  const [sheetTranslateY] = useState(() => new Animated.Value(fullScreen ? 40 : 320));
  const keyboardHeight = useKeyboardHeight();

  useEffect(() => {
    if (!visible) {
      backdropOpacity.setValue(0);
      sheetTranslateY.setValue(fullScreen ? 40 : 320);
      return;
    }

    backdropOpacity.setValue(0);
    sheetTranslateY.setValue(fullScreen ? 32 : 260);
    Animated.parallel([
      Animated.timing(backdropOpacity, {
        toValue: 1,
        duration: 190,
        useNativeDriver: true,
      }),
      Animated.spring(sheetTranslateY, {
        toValue: 0,
        damping: 22,
        stiffness: 240,
        mass: 0.85,
        useNativeDriver: true,
      }),
    ]).start();
  }, [backdropOpacity, fullScreen, sheetTranslateY, visible]);

  const handleBackdropPress = onBackdropPress ?? onRequestClose;
  const androidKeyboardPad =
    avoidKeyboard && Platform.OS === 'android' && keyboardHeight > 0
      ? { paddingBottom: keyboardHeight }
      : undefined;

  return (
    <Modal
      visible={visible}
      transparent
      animationType="none"
      statusBarTranslucent={Platform.OS === 'android'}
      onRequestClose={onRequestClose}
    >
      <KeyboardAvoidingView
        behavior={avoidKeyboard && Platform.OS === 'ios' ? 'padding' : undefined}
        style={[styles.root, androidKeyboardPad]}
      >
        <Animated.View
          pointerEvents="box-none"
          style={[styles.backdrop, { opacity: backdropOpacity }]}
        >
          {!fullScreen ? (
            <Pressable
              style={StyleSheet.absoluteFill}
              accessibilityLabel="Tutup panel"
              accessibilityRole="button"
              onPress={handleBackdropPress}
            />
          ) : null}
        </Animated.View>

        <Animated.View
          style={[
            fullScreen ? styles.fullScreenWrap : styles.sheetWrap,
            sheetStyle,
            { transform: [{ translateY: sheetTranslateY }] },
          ]}
          accessibilityViewIsModal
        >
          {children}
        </Animated.View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    justifyContent: 'flex-end',
  },
  backdrop: {
    ...StyleSheet.absoluteFill,
    backgroundColor: Colors.backdrop,
  },
  sheetWrap: {
    width: '100%',
  },
  fullScreenWrap: {
    flex: 1,
    width: '100%',
  },
});
