import { AppButton } from '@/components/ui/AppButton';
import { AppCard } from '@/components/ui/AppCard';
import { AppIcon, type AppIconName } from '@/components/ui/AppIcon';
import { FilterChip } from '@/components/ui/FilterChip';
import { InfoBanner } from '@/components/ui/InfoBanner';
import { ScreenContainer } from '@/components/ui/ScreenContainer';
import { SkeletonCard } from '@/components/ui/SkeletonCard';
import {
  Colors,
  FontFamily,
  FontSize,
  Radius,
  Spacing,
} from '@/constants/theme';
import { useAuth } from '@/contexts/AuthContext';
import { BulkInsertModal } from '@/features/aslab/BulkInsertModal';
import { CourseManagementModal } from '@/features/aslab/CourseManagementModal';
import { ManageAsprakModal } from '@/features/aslab/ManageAsprakModal';
import { MemberTransferModal } from '@/features/aslab/MemberTransferModal';
import { LabManagementModal } from '@/features/maps/LabManagementModal';
import { useLaboratoryData } from '@/features/maps/useMapsData';
import { NotificationBell } from '@/features/notifications/NotificationBell';
import type { BulkType } from '@/services/aslab/bulkCsvService';
import { getFirebaseDb } from '@/config/firebase';
import { activeLaboratories, readLaboratoryCourse, type LaboratoryCourse } from '@/services/maps/laboratories';
import type { Laboratory } from '@/types/laboratory';
import { Redirect } from 'expo-router';
import { collection, onSnapshot } from 'firebase/firestore';
import { useEffect, useState } from 'react';
import {
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';

interface ToolRowProps {
  icon: AppIconName;
  iconBg: string;
  iconColor: string;
  title: string;
  subtitle: string;
  onPress: () => void;
  last?: boolean;
}

function ToolRow({
  icon,
  iconBg,
  iconColor,
  title,
  subtitle,
  onPress,
  last = false,
}: ToolRowProps) {
  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => [
        styles.toolRow,
        !last && styles.toolRowBorder,
        pressed && styles.toolRowPressed,
      ]}
    >
      <View style={[styles.toolIconBox, { backgroundColor: iconBg }]}>
        <AppIcon name={icon} size={18} color={iconColor} />
      </View>
      <View style={styles.toolTextCol}>
        <Text style={styles.toolTitle}>{title}</Text>
        <Text style={styles.toolSub} numberOfLines={1}>
          {subtitle}
        </Text>
      </View>
      <AppIcon name="arrow-up-right" size={16} color={Colors.textMuted} />
    </Pressable>
  );
}

export default function KelolaLabScreen() {
  const { pengguna } = useAuth();
  const isAslab = pengguna?.role === 'aslab';
  const labData = useLaboratoryData(true);
  const laboratories = (labData.snapshot?.laboratories ?? []) as Laboratory[];

  const [catalog, setCatalog] = useState<{ courses: LaboratoryCourse[]; fromCache: boolean }>();
  const [catalogError, setCatalogError] = useState(false);
  const [selectedCourseId, setSelectedCourseId] = useState<string>();

  useEffect(() => {
    if (!isAslab) return;
    return onSnapshot(collection(getFirebaseDb(), 'courses'), { includeMetadataChanges: true }, (snapshot) => {
      if (snapshot.metadata.hasPendingWrites) return;
      const courses = snapshot.docs.flatMap((doc) => {
        const course = readLaboratoryCourse(doc.id, doc.data());
        return course ? [course] : [];
      }).sort((a, b) => a.kode.localeCompare(b.kode, 'id'));
      setCatalog({ courses, fromCache: snapshot.metadata.fromCache });
      setCatalogError(false);
    }, () => setCatalogError(true));
  }, [isAslab]);

  const courses = catalog?.courses ?? [];
  const availableCourses = courses.filter((course) => course.aktif);
  const catalogReady = catalog?.fromCache === false && !catalogError;
  const [selectedLabId, setSelectedLabId] = useState<string>('');
  const [bulkModalType, setBulkModalType] = useState<BulkType | null>(null);
  const [transferModalVisible, setTransferModalVisible] = useState(false);
  const [manageAsprakVisible, setManageAsprakVisible] = useState(false);
  const [courseModalVisible, setCourseModalVisible] = useState(false);
  const [singleLabModalVisible, setSingleLabModalVisible] = useState(false);
  const [editingLabId, setEditingLabId] = useState<string | null>(null);
  const [feedbackSuccess, setFeedbackSuccess] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  useEffect(() => {
    if (!feedbackSuccess || manageAsprakVisible) return;
    const timer = setTimeout(() => setFeedbackSuccess(null), 2000);
    return () => clearTimeout(timer);
  }, [feedbackSuccess, manageAsprakVisible]);

  const handleRefresh = () => {
    setRefreshing(true);
    labData.retry();
    setTimeout(() => setRefreshing(false), 550);
  };

  if (pengguna && pengguna.role !== 'aslab') {
    return <Redirect href="/jadwal" />;
  }

  const selectedCourse = availableCourses.find((course) => course.id === selectedCourseId);
  const activeLabs = activeLaboratories(laboratories, selectedCourse?.id);
  const currentLab =
    activeLabs.find((l: Laboratory) => l.id === selectedLabId) ?? activeLabs[0];
  const targetCourse = availableCourses.find((course) => course.id === currentLab?.courseId);
  const creationCourse = selectedCourse ?? (availableCourses.length === 1 ? availableCourses[0] : undefined);
  const classActionCourse = creationCourse ?? targetCourse;
  const bulkCourse = bulkModalType === 'laboratorium' ? creationCourse : classActionCourse;
  const transferCourse = classActionCourse;
  const transferLabs = transferCourse ? activeLaboratories(laboratories, transferCourse.id) : [];
  const editingLab = laboratories.find((lab) => lab.id === editingLabId);

  function checkCourseCatalog() {
    setActionError(null);
    if (catalogReady && availableCourses.length > 0) return true;
    setActionError(catalogReady
      ? 'Belum ada mata kuliah aktif. Tambahkan mata kuliah terlebih dahulu melalui Kelola Matkul.'
      : 'Katalog mata kuliah belum terkonfirmasi. Periksa koneksi lalu coba lagi.');
    return false;
  }

  function checkTargetCourse() {
    if (!checkCourseCatalog()) return false;
    if (classActionCourse) return true;
    setActionError('Pilih mata kuliah terlebih dahulu untuk mengelola kelas dan anggota.');
    return false;
  }

  function openBulkModal(type: BulkType) {
    if (type === 'laboratorium') {
      if (!checkCourseCatalog()) return;
      if (!creationCourse) {
        setActionError('Pilih filter mata kuliah untuk menentukan tujuan impor laboratorium.');
        return;
      }
    } else if (!checkTargetCourse()) return;
    setFeedbackSuccess(null);
    setBulkModalType(type);
  }

  function handleSuccess(msg: string) {
    setFeedbackSuccess(msg);
  }

  function handleOpenAddLab() {
    if (!checkCourseCatalog()) return;
    setEditingLabId(null);
    setSingleLabModalVisible(true);
  }

  function handleOpenEditLab(labId: string) {
    setSelectedLabId(labId);
    setEditingLabId(labId);
    setActionError(null);
    setSingleLabModalVisible(true);
  }

  return (
    <ScreenContainer
      variant="gradient"
      hasTabBar={true}
      onRefresh={handleRefresh}
      refreshing={refreshing}
    >
      <View style={styles.content}>
        {/* Header Section */}
        <View style={styles.headerRow}>
          <View style={styles.headerTextCol}>
            <Text style={styles.title}>Kelola Lab</Text>
            <Text style={styles.subtitle}>
              Pengaturan lab, CSV & mutasi
            </Text>
          </View>
          <View style={styles.headerActions}>
            <NotificationBell />
            <AppButton
              label="+ Tambah"
              variant="primary"
              size="sm"
              onPress={handleOpenAddLab}
            />
          </View>
        </View>

        {feedbackSuccess ? (
          <InfoBanner tone="success" message={feedbackSuccess} />
        ) : null}
        {actionError ? <InfoBanner tone="warning" message={actionError} /> : null}
        {catalogError ? (
          <InfoBanner tone="warning" message="Katalog mata kuliah gagal dimuat dari Firestore." />
        ) : !actionError && catalogReady && availableCourses.length === 0 ? (
          <InfoBanner tone="warning" message="Belum ada mata kuliah aktif. Tambahkan mata kuliah terlebih dahulu melalui Kelola Matkul." />
        ) : null}

        {/* 1. Pemilih Mata Kuliah */}
        <View style={styles.section}>
          <View style={styles.sectionHeaderRow}>
            <Text style={styles.sectionTitle}>Mata Kuliah</Text>
            <TouchableOpacity
              accessibilityRole="button"
              accessibilityLabel="Kelola mata kuliah"
              onPress={() => {
                setActionError(null);
                setCourseModalVisible(true);
              }}
              style={styles.manageCourseBtn}
            >
              <AppIcon name="book-open" size={13} color={Colors.primary} />
              <Text style={styles.manageCourseBtnText}>+ Kelola Matkul</Text>
            </TouchableOpacity>
          </View>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.courseChipRow}
          >
            <FilterChip label="Semua" active={!selectedCourse} onPress={() => { setSelectedCourseId(undefined); setActionError(null); }} />
            {availableCourses.map((course) => (
              <FilterChip
                key={course.id}
                label={`${course.kode} · ${course.nama}`}
                active={selectedCourse?.id === course.id}
                onPress={() => { setSelectedCourseId(course.id); setActionError(null); }}
              />
            ))}
          </ScrollView>
        </View>

        {/* 2. Daftar Laboratorium Aktif */}
        <View style={styles.section}>
          <Text style={styles.sectionTitle}>
            Laboratorium Aktif ({activeLabs.length})
          </Text>

          {labData.snapshot === undefined && !labData.error ? (
            <View style={styles.labsList}>
              <SkeletonCard />
              <SkeletonCard />
            </View>
          ) : activeLabs.length === 0 ? (
            <InfoBanner
              tone="neutral"
              message="Belum ada laboratorium terdaftar. Tambah manual atau impor data melalui CSV."
            />
          ) : (
            <View style={styles.labsList}>
              {activeLabs.map((lab: Laboratory) => {
                const isCurrent = currentLab?.id === lab.id;
                const linkedCourse = courses.find((course) => course.id === lab.courseId);
                return (
                  <AppCard
                    key={lab.id}
                    variant="glass"
                    onPress={() => setSelectedLabId(lab.id)}
                    style={[styles.labItemCard, isCurrent && styles.labItemCardSelected]}
                  >
                    <View style={styles.labCardHeader}>
                      <View style={styles.labTitleRow}>
                        <Text style={styles.labName}>{lab.nama}</Text>
                        {isCurrent ? (
                          <View style={styles.selectedPill}>
                            <Text style={styles.selectedPillText}>Dipilih</Text>
                          </View>
                        ) : null}
                        <TouchableOpacity
                          hitSlop={8}
                          onPress={() => handleOpenEditLab(lab.id)}
                          style={styles.editIconBtn}
                        >
                          <AppIcon name="sliders" size={14} color={Colors.primary} />
                        </TouchableOpacity>
                      </View>
                    </View>

                    <View style={styles.kvContainer}>
                      <View style={styles.kvRow}>
                        <Text style={styles.kvKey}>Mata Kuliah</Text>
                        <Text style={styles.kvVal}>
                          {linkedCourse ? `${linkedCourse.kode}${linkedCourse.aktif ? '' : ' (nonaktif)'}`
                            : lab.courseId ? 'Belum terverifikasi' : 'Belum ditetapkan'}
                        </Text>
                      </View>
                      <View style={styles.kvRow}>
                        <Text style={styles.kvKey}>Lokasi</Text>
                        <Text style={styles.kvVal}>{lab.gedung || 'Belum diatur'}</Text>
                      </View>
                      <View style={styles.kvRow}>
                        <Text style={styles.kvKey}>Radius Geofence</Text>
                        <Text style={styles.kvVal}>{lab.radiusMeters} meter</Text>
                      </View>
                      <View style={[styles.kvRow, styles.kvRowLast]}>
                        <Text style={styles.kvKey}>Toleransi & Denda</Text>
                        <Text style={styles.kvVal}>
                          {lab.gracePeriodMinutes ?? 15} mnt · Rp
                          {(lab.lateFineAmount ?? 10000).toLocaleString('id-ID')}
                        </Text>
                      </View>
                    </View>
                  </AppCard>
                );
              })}
            </View>
          )}
        </View>

        {/* 3. Impor Data CSV & Mutasi Anggota */}
        <View style={styles.section}>
          <Text style={styles.sectionTitle}>Impor Massal (CSV) & Mutasi</Text>
          <AppCard variant="glass" style={styles.toolsCard}>
            <ToolRow
              icon="layers"
              iconBg={Colors.neutralSoft}
              iconColor={Colors.text}
              title="Impor Data Laboratorium"
              subtitle={creationCourse ? `Tambah banyak lab untuk ${creationCourse.kode}` : 'Pilih mata kuliah tujuan'}
              onPress={() => openBulkModal('laboratorium')}
            />
            <ToolRow
              icon="users"
              iconBg={Colors.neutralSoft}
              iconColor={Colors.text}
              title="Impor Daftar Praktikan"
              subtitle={
                classActionCourse
                  ? `Daftarkan praktikan ke kelas ${classActionCourse.kode}`
                  : 'Pilih mata kuliah lalu pilih kelas tujuan'
              }
              onPress={() => openBulkModal('praktikan')}
            />
            <ToolRow
              icon="user"
              iconBg={Colors.neutralSoft}
              iconColor={Colors.text}
              title="Kelola Asprak Kelas (Satuan)"
              subtitle={
                classActionCourse
                  ? `Tambah/copot Asprak per kelas di ${classActionCourse.kode}`
                  : 'Pilih mata kuliah terlebih dahulu'
              }
              onPress={() => {
                if (checkTargetCourse()) setManageAsprakVisible(true);
              }}
            />
            <ToolRow
              icon="user"
              iconBg={Colors.neutralSoft}
              iconColor={Colors.text}
              title="Impor Penugasan Asprak"
              subtitle={
                classActionCourse
                  ? `Tugaskan Asprak ke kelas ${classActionCourse.kode} via CSV`
                  : 'Pilih mata kuliah lalu pilih kelas tujuan'
              }
              onPress={() => openBulkModal('asprak')}
            />
            <ToolRow
              icon="repeat"
              iconBg={Colors.neutralSoft}
              iconColor={Colors.text}
              title="Transfer Anggota Antar Kelas"
              subtitle="Pindahkan Praktikan/Asprak tanpa ubah jadwal"
              onPress={() => {
                if (checkTargetCourse()) setTransferModalVisible(true);
              }}
              last={true}
            />
          </AppCard>
        </View>
      </View>

      {/* Bulk Insert Modal */}
      {bulkModalType && pengguna && bulkCourse ? (
        <BulkInsertModal
          visible={Boolean(bulkModalType)}
          type={bulkModalType}
          actor={pengguna}
          courseId={bulkCourse.id}
          courseNama={bulkCourse.nama}
          targetLabId={currentLab?.id}
          targetLabNama={currentLab?.nama}
          onClose={() => setBulkModalType(null)}
          onSuccess={handleSuccess}
        />
      ) : null}

      {/* Member Transfer Modal */}
      {transferModalVisible && pengguna ? (
        <MemberTransferModal
          visible={transferModalVisible}
          actor={pengguna}
          laboratories={transferLabs}
          courseId={transferCourse?.id}
          onClose={() => setTransferModalVisible(false)}
          onSuccess={handleSuccess}
        />
      ) : null}

      {/* Manage Asprak Modal */}
      {manageAsprakVisible && pengguna && classActionCourse ? (
        <ManageAsprakModal
          visible={manageAsprakVisible}
          actor={pengguna}
          courseId={classActionCourse.id}
          courseNama={classActionCourse.nama}
          onClose={() => setManageAsprakVisible(false)}
          onSuccess={handleSuccess}
        />
      ) : null}

      {/* Course Management Modal */}
      {courseModalVisible && pengguna ? (
        <CourseManagementModal
          visible={courseModalVisible}
          actor={pengguna}
          courses={courses}
          writable={catalogReady}
          onClose={() => setCourseModalVisible(false)}
          onSuccess={(msg, savedCourse) => {
            if (savedCourse?.aktif) {
              setSelectedCourseId(savedCourse.id);
            }
            handleSuccess(msg);
          }}
        />
      ) : null}

      {/* Single Lab Management Modal */}
      {singleLabModalVisible && pengguna ? (
        <LabManagementModal
          visible={singleLabModalVisible}
          actor={pengguna}
          laboratories={laboratories}
          courses={courses}
          initialLabId={editingLabId}
          initialCourseId={editingLab?.courseId ?? creationCourse?.id}
          writable={catalogReady && labData.snapshot?.fromCache === false}
          onClose={() => setSingleLabModalVisible(false)}
        />
      ) : null}
    </ScreenContainer>
  );
}

const styles = StyleSheet.create({
  content: {
    gap: Spacing.lg,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: Spacing.sm,
  },
  headerTextCol: {
    flex: 1,
    gap: 2,
  },
  headerActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  title: {
    fontSize: FontSize.xl,
    fontFamily: FontFamily.semibold,
    color: Colors.text,
  },
  subtitle: {
    fontSize: FontSize.xs,
    fontFamily: FontFamily.regular,
    color: Colors.textMuted,
  },
  section: {
    gap: Spacing.sm,
  },
  sectionHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: Spacing.sm,
  },
  manageCourseBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: Radius.pill,
    backgroundColor: Colors.primarySoft,
  },
  manageCourseBtnText: {
    fontSize: FontSize.xs,
    fontFamily: FontFamily.semibold,
    color: Colors.primary,
  },
  sectionTitle: {
    fontSize: FontSize.sm,
    fontFamily: FontFamily.semibold,
    color: Colors.text,
  },
  courseChipRow: {
    flexDirection: 'row',
    gap: Spacing.sm,
    paddingVertical: 2,
  },
  labsList: {
    gap: Spacing.sm,
  },
  labItemCard: {
    padding: Spacing.md,
    borderRadius: Radius.md,
  },
  labItemCardSelected: {
    borderColor: Colors.primary,
    borderWidth: 1.5,
    backgroundColor: Colors.glassStrong,
  },
  labCardHeader: {
    gap: 2,
  },
  labTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: Spacing.xs,
  },
  labName: {
    flex: 1,
    fontSize: FontSize.sm,
    fontFamily: FontFamily.semibold,
    color: Colors.text,
  },
  editIconBtn: {
    width: 28,
    height: 28,
    borderRadius: Radius.pill,
    backgroundColor: Colors.primarySoft,
    alignItems: 'center',
    justifyContent: 'center',
  },
  selectedPill: {
    backgroundColor: Colors.primarySoft,
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: Radius.pill,
  },
  selectedPillText: {
    fontSize: 10,
    fontFamily: FontFamily.semibold,
    color: Colors.primary,
  },
  kvContainer: {
    marginTop: Spacing.sm,
    borderTopWidth: 1,
    borderTopColor: Colors.border,
    paddingTop: Spacing.xs,
  },
  kvRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingVertical: 5,
    borderBottomWidth: 1,
    borderBottomColor: Colors.border,
  },
  kvRowLast: {
    borderBottomWidth: 0,
    paddingBottom: 0,
  },
  kvKey: {
    fontSize: FontSize.xs,
    fontFamily: FontFamily.regular,
    color: Colors.textMuted,
  },
  kvVal: {
    fontSize: FontSize.xs,
    fontFamily: FontFamily.medium,
    color: Colors.text,
  },
  toolsCard: {
    padding: 0,
    borderRadius: Radius.lg,
    overflow: 'hidden',
  },
  toolRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.md,
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.md - 2,
  },
  toolRowBorder: {
    borderBottomWidth: 1,
    borderBottomColor: Colors.border,
  },
  toolRowPressed: {
    backgroundColor: Colors.primarySoft,
    transform: [{ scale: Platform.OS === 'web' ? 1 : 0.99 }],
  },
  toolIconBox: {
    width: 36,
    height: 36,
    borderRadius: Radius.sm,
    alignItems: 'center',
    justifyContent: 'center',
  },
  toolTextCol: {
    flex: 1,
    gap: 1,
  },
  toolTitle: {
    fontSize: FontSize.sm,
    fontFamily: FontFamily.semibold,
    color: Colors.text,
  },
  toolSub: {
    fontSize: FontSize.xs,
    fontFamily: FontFamily.regular,
    color: Colors.textMuted,
  },
});
