import { AppButton } from '@/components/ui/AppButton';
import { FormField } from '@/components/ui/FormField';
import { InfoBanner } from '@/components/ui/InfoBanner';
import { Colors, FontSize, Radius, Spacing } from '@/constants/theme';
import type { ProfilPengguna } from '@/services/authService';
import {
  DEFAULT_GRACE_PERIOD_MINUTES,
  DEFAULT_LAB_RADIUS,
  DEFAULT_LATE_FINE_AMOUNT,
  validCoordinates,
  validRadius,
  type LaboratoryCourse,
} from '@/services/maps/laboratories';
import { archiveLaboratory, retryLaboratorySynchronization, saveLaboratory, type LaboratorySaveResult } from '@/services/maps/laboratoryService';
import type { Laboratory, LaboratoryCoordinates } from '@/types/laboratory';
import * as Location from 'expo-location';
import { useEffect, useRef, useState } from 'react';
import { Keyboard, StyleSheet, Text, View } from 'react-native';
import { LabPickerMap, LabPreview } from './LaboratoryMap';
import { MapSheet } from './MapSheet';

const fields = [
  ['nama', 'Nama laboratorium', 'Contoh: Lab Komputer 1', true],
  ['kode', 'Kode singkat', 'Contoh: LAB-1', true],
  ['gedung', 'Gedung dan lantai', 'Contoh: Gedung E Lantai 2', true],
  ['kapasitas', 'Kapasitas (orang)', 'Contoh: 40', true],
  ['latitude', 'Latitude', 'Contoh: -7.0518', true],
  ['longitude', 'Longitude', 'Contoh: 110.4392', true],
  ['radiusMeters', 'Radius (meter)', 'Contoh: 30', true],
  ['gracePeriodMinutes', 'Toleransi keterlambatan (menit)', 'Contoh: 15', true],
  ['lateFineAmount', 'Nominal denda keterlambatan (Rp)', 'Contoh: 10000', true],
] as const;

type Draft = Record<(typeof fields)[number][0], string>;
const blank: Draft = {
  nama: '', kode: '', gedung: '', latitude: '', longitude: '',
  radiusMeters: String(DEFAULT_LAB_RADIUS), kapasitas: '',
  gracePeriodMinutes: String(DEFAULT_GRACE_PERIOD_MINUTES),
  lateFineAmount: String(DEFAULT_LATE_FINE_AMOUNT),
};
const COORDINATE_DECIMALS = 7;

function decimal(value: string): number {
  const normalized = value.trim().replace(',', '.');
  return /^-?(?:\d+(?:\.\d*)?|\.\d+)$/.test(normalized) ? Number(normalized) : NaN;
}

function draftForLab(lab?: Laboratory): Draft {
  return lab
    ? {
      nama: lab.nama,
      kode: lab.kode,
      gedung: lab.gedung,
      kapasitas: String(lab.kapasitas),
      latitude: String(lab.latitude),
      longitude: String(lab.longitude),
      radiusMeters: String(lab.radiusMeters),
      gracePeriodMinutes: String(lab.gracePeriodMinutes ?? DEFAULT_GRACE_PERIOD_MINUTES),
      lateFineAmount: String(lab.lateFineAmount ?? DEFAULT_LATE_FINE_AMOUNT),
    }
    : blank;
}

export function LabManagementModal({
  visible, actor, laboratories, courses, location, writable, initialLabId, initialCourseId, onClose,
}: {
  visible: boolean;
  actor: ProfilPengguna;
  laboratories: readonly Laboratory[];
  courses: readonly LaboratoryCourse[];
  location?: LaboratoryCoordinates;
  writable: boolean;
  initialLabId?: string | null;
  initialCourseId?: string;
  onClose: () => void;
}) {
  const [editor, setEditor] = useState<{ id?: string; draft: Draft } | undefined>(() => {
    if (!initialLabId) return undefined;
    const target = laboratories.find((lab) => lab.id === initialLabId);
    return target ? { id: target.id, draft: draftForLab(target) } : undefined;
  });
  const [error, setError] = useState<string>();
  const [success, setSuccess] = useState<string>();
  const [syncWarning, setSyncWarning] = useState<Extract<LaboratorySaveResult, { status: 'SAVED_WITH_SYNC_ERROR' }>>();
  const [selectedCourseId, setSelectedCourseId] = useState(initialCourseId);
  const [busy, setBusy] = useState(false);
  const [locating, setLocating] = useState(false);
  const [confirmArchive, setConfirmArchive] = useState(false);
  const [picker, setPicker] = useState<{ center: LaboratoryCoordinates | null; point: LaboratoryCoordinates | null }>();
  const inFlight = useRef(false);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  function edit(lab?: Laboratory) {
    setEditor({
      id: lab?.id,
      draft: draftForLab(lab),
    });
    setError(undefined);
    setSuccess(undefined);
    setConfirmArchive(false);
  }

  function change(field: keyof Draft, value: string) {
    setEditor((current) => current ? { ...current, draft: { ...current.draft, [field]: value } } : current);
  }

  function reset() {
    setEditor(undefined);
    setError(undefined);
    setConfirmArchive(false);
  }

  async function write(operation: () => Promise<LaboratorySaveResult | void>, confirmation: string) {
    if (inFlight.current || !writable) return;
    inFlight.current = true;
    setBusy(true);
    setError(undefined);
    setSuccess(undefined);
    try {
      const result = await operation();
      if (result?.status === 'FAILED') throw result.cause;
      if (mounted.current) {
        reset();
        if (result?.status === 'SAVED_WITH_SYNC_ERROR') {
          setSyncWarning(result);
        } else {
          if (result?.status === 'SAVED') {
            const { laboratoryId } = result;
            setSyncWarning((previous) => previous?.laboratoryId === laboratoryId ? undefined : previous);
          }
          setSuccess(confirmation);
        }
      }
    } catch (cause) {
      if (!mounted.current) return;
      const code = (cause as { code?: string } | undefined)?.code;
      setError(code === 'permission-denied'
        ? 'Firestore menolak perubahan laboratorium. Hubungi pengelola proyek.'
        : cause instanceof Error && !code
          ? cause.message
          : 'Perubahan gagal disimpan. Periksa koneksi lalu coba lagi.');
    } finally {
      inFlight.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  if (!visible || actor.role !== 'aslab') return null;
  const draft = editor?.draft;
  const currentLab = laboratories.find((lab) => lab.id === editor?.id);
  const activeCourses = courses.filter((course) => course.aktif);
  const selectedCourse = activeCourses.find((course) => course.id === selectedCourseId)
    ?? (activeCourses.length === 1 ? activeCourses[0] : undefined);
  const linkedCourse = currentLab && courses.find((course) => course.id === currentLab.courseId);
  const latitude = decimal(draft?.latitude ?? '');
  const longitude = decimal(draft?.longitude ?? '');
  const radiusMeters = decimal(draft?.radiusMeters ?? '');

  function openPicker() {
    if (!draft || busy) return;
    Keyboard.dismiss();
    const center = validCoordinates(latitude, longitude) ? { latitude, longitude }
      : location && validCoordinates(location.latitude, location.longitude)
        ? { latitude: location.latitude, longitude: location.longitude } : null;
    setPicker({ center, point: null });
  }

  function pickLocation(point: LaboratoryCoordinates) {
    if (!validCoordinates(point.latitude, point.longitude)) return;
    const coordinates = {
      latitude: Number(point.latitude.toFixed(COORDINATE_DECIMALS)),
      longitude: Number(point.longitude.toFixed(COORDINATE_DECIMALS)),
    };
    setPicker((current) => current ? { ...current, point: coordinates } : current);
  }

  function confirmLocation() {
    const point = picker?.point;
    if (!point || !validCoordinates(point.latitude, point.longitude)) return;
    setEditor((current) => current ? {
      ...current,
      draft: {
        ...current.draft,
        latitude: point.latitude.toFixed(COORDINATE_DECIMALS),
        longitude: point.longitude.toFixed(COORDINATE_DECIMALS),
      },
    } : current);
    setPicker(undefined);
  }

  if (picker) {
    const { center, point } = picker;
    const cancel = () => setPicker(undefined);
    return (
      <MapSheet title="Pilih Lokasi di Peta" onClose={cancel} fullScreen>
        <Text style={styles.pickerHint}>Ketuk peta untuk memilih lokasi laboratorium.</Text>
        <LabPickerMap center={center} point={point} radius={validRadius(radiusMeters) ? radiusMeters : null}
          onLocationPicked={pickLocation} />
        <View style={styles.pickerFooter}>
          <View style={styles.pickerCoordinates} accessibilityLiveRegion="polite">
            <Text style={styles.text}>Latitude {point?.latitude.toFixed(COORDINATE_DECIMALS) ?? '–'}</Text>
            <Text style={styles.text}>Longitude {point?.longitude.toFixed(COORDINATE_DECIMALS) ?? '–'}</Text>
          </View>
          <View style={styles.pickerActions}>
            <AppButton label="Batal" variant="secondary" onPress={cancel} style={styles.pickerButton} />
            <AppButton label="Gunakan Lokasi Ini" disabled={!point} onPress={confirmLocation} style={styles.pickerButton} />
          </View>
        </View>
      </MapSheet>
    );
  }

  return (
    <MapSheet title="Kelola laboratorium" onClose={onClose}>
      {!writable ? <InfoBanner tone="warning" message="Tunggu koneksi Firestore untuk menyimpan perubahan." /> : null}
      {busy ? <InfoBanner message="Menunggu Firestore mengonfirmasi penyimpanan…" /> : null}
      {error ? <InfoBanner tone="danger" message={error} /> : null}
      {success ? <InfoBanner tone="success" message={success} /> : null}
      {syncWarning ? (
        <>
          <InfoBanner tone="warning" message={`Laboratorium tersimpan. ${syncWarning.updatedSessions} sesi diperbarui sebelum ${syncWarning.error.stage === 'sessions-query' ? 'pemuatan sesi' : 'sinkronisasi sesi'} gagal${syncWarning.error.code ? ` (${syncWarning.error.code})` : ''}.`} />
          {!draft ? <AppButton label="Ulangi sinkronisasi sesi" variant="secondary" disabled={!writable || busy}
            onPress={() => void write(
              () => retryLaboratorySynchronization(actor, syncWarning.laboratoryId), 'Sinkronisasi sesi berhasil.',
            )} /> : null}
        </>
      ) : null}
      {!draft ? (
        <>
          <AppButton label="Tambah laboratorium" onPress={() => edit()} disabled={!writable || busy || activeCourses.length === 0} />
          {!laboratories.length ? <Text style={styles.text}>Belum ada data laboratorium dari Firestore.</Text> : null}
          {laboratories.map((lab) => (
            <View key={lab.id} style={styles.row}>
              <View style={styles.rowDetails}>
                <Text style={styles.label}>
                  {lab.nama} ({lab.kode})
                </Text>
                <Text style={styles.text}>
                  {lab.gedung ? `${lab.gedung} · ` : ''}
                  Kapasitas {lab.kapasitas} · Radius {lab.radiusMeters} m
                  {!lab.aktif ? ' · Diarsipkan' : ''}
                </Text>
              </View>
              <AppButton label="Edit" onPress={() => edit(lab)} variant="secondary" size="sm" disabled={busy} />
            </View>
          ))}
        </>
      ) : (
        <>
          <Text accessibilityRole="header" style={styles.label}>{editor.id ? 'Edit laboratorium' : 'Laboratorium baru'}</Text>
          {fields.map(([key, label, placeholder, required]) => (
            <FormField
              key={key}
              label={label}
              required={required}
              placeholder={placeholder}
              accessibilityLabel={label}
              value={draft[key]}
              editable={!busy}
              autoCapitalize={key === 'kode' ? 'characters' : 'none'}
              keyboardType={
                key === 'kapasitas' || key === 'gracePeriodMinutes' || key === 'lateFineAmount'
                  ? 'number-pad'
                  : key === 'radiusMeters'
                    ? 'decimal-pad'
                    : 'default'
              }
              onChangeText={(value) => change(key, value)}
            />
          ))}
          <View style={styles.quickLocRow}>
            <View style={styles.quickLocCol}>
              <AppButton label="Pilih Lokasi di Peta" variant="secondary" size="sm" disabled={busy} onPress={openPicker} />
            </View>
            <View style={styles.quickLocCol}>
              <AppButton
                label={locating ? 'Mencari GPS...' : 'Gunakan lokasi saat ini'}
                variant="secondary"
                size="sm"
                disabled={busy || locating}
                onPress={async () => {
                  if (location && validCoordinates(location.latitude, location.longitude)) {
                    change('latitude', String(location.latitude));
                    change('longitude', String(location.longitude));
                    return;
                  }
                  setLocating(true);
                  setError(undefined);
                  try {
                    const perm = await Location.requestForegroundPermissionsAsync();
                    if (perm.status !== 'granted') {
                      setError('Izin lokasi ditolak. Aktifkan izin lokasi untuk mengambil koordinat.');
                      return;
                    }
                    const pos = await Location.getCurrentPositionAsync({
                      accuracy: Location.Accuracy.Balanced,
                    });
                    change('latitude', pos.coords.latitude.toFixed(COORDINATE_DECIMALS));
                    change('longitude', pos.coords.longitude.toFixed(COORDINATE_DECIMALS));
                  } catch {
                    setError('Gagal mengambil lokasi GPS saat ini.');
                  } finally {
                    if (mounted.current) setLocating(false);
                  }
                }}
              />
            </View>
          </View>
          {validCoordinates(latitude, longitude) && validRadius(radiusMeters) ? (
            <LabPreview point={{ latitude, longitude }} radius={radiusMeters} />
          ) : null}
          {editor.id && !linkedCourse ? (
            <InfoBanner tone="warning" message="Mata kuliah lab belum ditetapkan atau belum terverifikasi. Minta pengelola memeriksa relasinya sebelum mengubah lab." />
          ) : !editor.id && activeCourses.length === 0 ? (
            <InfoBanner tone="warning" message="Belum ada mata kuliah aktif di katalog Firestore." />
          ) : null}
          {!editor.id && activeCourses.length > 1 ? (
            <View>
              <Text style={styles.label}>Mata kuliah</Text>
              {activeCourses.map((course) => (
                <AppButton key={course.id} label={`${course.kode} · ${course.nama}`} variant={course.id === selectedCourse?.id ? 'primary' : 'secondary'}
                  size="sm" disabled={busy} onPress={() => setSelectedCourseId(course.id)} />
              ))}
            </View>
          ) : null}
          <AppButton
            label="Simpan laboratorium"
            disabled={busy || !writable || (editor.id ? !linkedCourse : !selectedCourse)}
            loading={busy && !confirmArchive}
            onPress={() => {
              if (editor.id ? !linkedCourse : !selectedCourse) return;
              const parsedGrace = decimal(draft.gracePeriodMinutes);
              const parsedFine = decimal(draft.lateFineAmount);
              void write(() => saveLaboratory(actor, {
                nama: draft.nama, kode: draft.kode, gedung: draft.gedung, latitude, longitude,
                radiusMeters, kapasitas: decimal(draft.kapasitas),
                gracePeriodMinutes: Number.isFinite(parsedGrace) ? parsedGrace : DEFAULT_GRACE_PERIOD_MINUTES,
                lateFineAmount: Number.isFinite(parsedFine) ? parsedFine : DEFAULT_LATE_FINE_AMOUNT,
                ...(!editor.id && selectedCourse ? { courseId: selectedCourse.id } : {}),
              }, editor.id), 'Laboratorium berhasil disimpan.');
            }}
          />
          {currentLab?.aktif && linkedCourse ? (
            confirmArchive ? (
              <View style={styles.confirmation}>
                <Text style={styles.text}>Arsipkan {currentLab.nama}? Penandanya akan hilang dari peta.</Text>
                <AppButton label="Konfirmasi arsip" variant="danger" disabled={!writable}
                  loading={busy} onPress={() => void write(
                    () => archiveLaboratory(actor, currentLab.id), 'Laboratorium berhasil diarsipkan.',
                  )} />
              </View>
            ) : (
              <AppButton label="Arsipkan laboratorium" variant="secondary" disabled={!writable || busy}
                onPress={() => setConfirmArchive(true)} />
            )
          ) : null}
          <AppButton label="Kembali ke daftar" onPress={reset} variant="ghost" disabled={busy} />
        </>
      )}
    </MapSheet>
  );
}

const styles = StyleSheet.create({
  label: { color: Colors.text, fontSize: FontSize.sm, fontWeight: '600' },
  text: { color: Colors.textMuted, fontSize: FontSize.xs },
  row: {
    flexDirection: 'row', alignItems: 'center', gap: Spacing.sm,
    backgroundColor: Colors.neutralSoft ?? '#F1F2F5', borderRadius: Radius?.md ?? 20,
    paddingHorizontal: 14, paddingVertical: 12,
  },
  rowDetails: { flex: 1, gap: 2 },
  quickLocRow: { flexDirection: 'row', gap: Spacing.sm },
  quickLocCol: { flex: 1 },
  confirmation: { gap: Spacing.sm, backgroundColor: Colors.dangerSoft, borderRadius: Radius?.md ?? 20, padding: Spacing.md },
  pickerHint: { color: Colors.textMuted, fontSize: FontSize.sm, paddingHorizontal: Spacing.lg, paddingVertical: Spacing.sm },
  pickerFooter: { paddingHorizontal: Spacing.md, paddingVertical: Spacing.sm, gap: Spacing.sm },
  pickerCoordinates: { flexDirection: 'row', flexWrap: 'wrap', columnGap: Spacing.md },
  pickerActions: { flexDirection: 'row', justifyContent: 'flex-end', gap: Spacing.sm, flexWrap: 'wrap' },
  pickerButton: { minHeight: 48 },
});
