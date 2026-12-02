import { useEffect, useState } from 'react';
import { Keyboard, Platform } from 'react-native';

/**
 * Mengembalikan tinggi keyboard aktif pada Android (edge-to-edge SDK 58),
 * sehingga form di dalam ScrollView dapat menambah ruang bawah secara akurat
 * dan selalu kembali ke 0 saat keyboard ditutup.
 */
export function useKeyboardHeight(): number {
  const [height, setHeight] = useState(0);

  useEffect(() => {
    if (Platform.OS !== 'android') return;

    const showSub = Keyboard.addListener('keyboardDidShow', (event) => {
      const next = Math.max(0, Math.round(event.endCoordinates?.height ?? 0));
      setHeight(next);
    });
    const hideSub = Keyboard.addListener('keyboardDidHide', () => {
      setHeight(0);
    });

    return () => {
      showSub.remove();
      hideSub.remove();
    };
  }, []);

  return height;
}
