import type { Router } from 'express';
import { FieldValue, Timestamp, type DocumentData, type Firestore, type Transaction } from 'firebase-admin/firestore';
import type { FirebaseIdentityAdapter } from './config/firebaseAdmin.ts';
import { HttpError } from './middleware/errorHandler.ts';
import { verifyFirebaseToken, type AuthenticatedUser } from './middleware/verifyFirebaseToken.ts';
import { enqueuePaymentEvent } from './paymentEvents.ts';
import { isApprovedLeaveForSession } from './paymentEvidence.ts';

export function isDocumentId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 512
    && !value.includes('/') && value !== '.' && value !== '..' && !/^__.*__$/.test(value);
}

export async function resolveSessionReferences(tx: Transaction, db: Firestore, session: DocumentData) {
  const classId = session.classId ?? session.kelasId;
  if (!isDocumentId(classId)) throw new HttpError('CLASS_UNAVAILABLE');
  const classroom = (await tx.get(db.collection('classes').doc(classId))).data();
  const courseId = classroom?.praktikumId;
  if (!classroom || !isDocumentId(courseId)
    || (session.courseId != null && session.courseId !== courseId)
    || (session.praktikumId != null && session.praktikumId !== courseId)) {
    throw new HttpError('CLASS_UNAVAILABLE');
  }
  const labId = session.labId === '' || session.labId == null ? classroom.labId : session.labId;
  if (!isDocumentId(labId)) throw new HttpError('LAB_UNAVAILABLE');
  const lab = (await tx.get(db.collection('laboratories').doc(labId))).data();
  if (!lab || lab.courseId !== courseId) throw new HttpError('LAB_UNAVAILABLE');
  return { classId, classroom, courseId, labId, lab };
}

export async function requireLabStaff(
  tx: Transaction, db: Firestore, actor: AuthenticatedUser, labId: string, lab: DocumentData,
) {
  if (actor.role === 'aslab') return;
  if (actor.role !== 'asprak' || lab.aktif !== true) throw new HttpError('FORBIDDEN');
  const assignment = (await tx.get(db.doc(`labAssignments/${labId}_${actor.uid}`))).data();
  if (!assignment || assignment.active !== true || (assignment.uid !== undefined && assignment.uid !== actor.uid)
    || (assignment.courseId !== undefined && assignment.courseId !== lab.courseId)) throw new HttpError('FORBIDDEN');
  if (assignment.labId === labId) return;
  if (assignment.labId == null && isDocumentId(assignment.classId)) {
    const classroom = (await tx.get(db.doc(`classes/${assignment.classId}`))).data();
    if (classroom?.labId === labId && classroom.praktikumId === lab.courseId) return;
  }
  throw new HttpError('FORBIDDEN');
}

function coordinate(value: unknown, limit: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= limit;
}

function wibTime(day: unknown, time: unknown) {
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)
    || typeof time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return NaN;
  const midnight = new Date(day + 'T00:00:00Z');
  if (!Number.isFinite(midnight.getTime()) || midnight.toISOString().slice(0, 10) !== day) return NaN;
  return Date.parse(day + 'T' + time + ':00+07:00');
}

function distanceBetween(latitude: number, longitude: number, labLat: number, labLng: number) {
  const rad = Math.PI / 180;
  const arc = Math.sin((latitude - labLat) * rad / 2) ** 2
    + Math.cos(latitude * rad) * Math.cos(labLat * rad) * Math.sin((longitude - labLng) * rad / 2) ** 2;
  return 12_742_000 * Math.asin(Math.sqrt(Math.min(1, arc)));
}

export function registerAttendance(api: Router, identity: FirebaseIdentityAdapter, db: Firestore, clock = Date.now) {
  api.get('/practicum/attendance-history', verifyFirebaseToken(identity), async (_req, res) => {
    const actor = res.locals.auth as AuthenticatedUser;
    if (actor.role !== 'praktikan') throw new HttpError('FORBIDDEN');
    const records = await db.collectionGroup('attendances').where('uid', '==', actor.uid).get();
    const owned = records.docs.filter((record) => {
      const path = record.ref.path.split('/');
      return path.length === 4 && path[0] === 'sessions' && path[3] === actor.uid
        && (record.get('sessionId') == null || record.get('sessionId') === path[1]);
    });
    const sessions = new Map((owned.length
      ? await db.getAll(...owned.map((record) => record.ref.parent.parent!)) : [])
      .map((snapshot) => [snapshot.id, snapshot.data()]));
    const classIds = [...new Set(owned.map((record) =>
      record.get('classId') ?? sessions.get(record.ref.parent.parent!.id)?.classId).filter(isDocumentId))];
    const classes = new Map((classIds.length
      ? await db.getAll(...classIds.map((id) => db.doc(`classes/${id}`))) : [])
      .map((snapshot) => [snapshot.id, snapshot.data()]));
    const history = owned.map((record) => {
      const sessionId = record.ref.parent.parent!.id;
      const data = record.data();
      const session = sessions.get(sessionId);
      const classId = data.classId ?? session?.classId ?? '';
      const classroom = classes.get(classId);
      const recordedAt = data.recordedAt;
      const timestamp = recordedAt instanceof Timestamp ? recordedAt.toDate().toISOString() : data.waktuPresensi;
      return {
        sesi: {
          id: sessionId, kelasId: classId, praktikumId: classroom?.praktikumId ?? '',
          asistenId: '', topik: session?.topik ?? 'Sesi Praktikum',
          tanggal: session?.tanggal ?? (typeof timestamp === 'string' ? timestamp.slice(0, 10) : ''),
          jamMulai: session?.jamMulai ?? '', jamSelesai: session?.jamSelesai ?? '',
          labId: data.labId ?? session?.labId, ruang: session?.labNama ?? session?.ruang ?? data.labId ?? 'Lab',
          status: 'ditutup',
        },
        presensi: { id: `pres-${sessionId}-${actor.uid}`, sesiId: sessionId, praktikanId: actor.uid,
          waktuPresensi: timestamp ?? '', lateStatus: data.lateStatus, lateMinutes: data.lateMinutes,
          fineId: data.fineId, catatan: data.catatan },
        status: 'hadir', archived: session?.archived === true, className: classroom?.nama,
      };
    });
    res.json(history);
  });

  api.post('/practicum/attendance', verifyFirebaseToken(identity), async (req, res) => {
    const actor = res.locals.auth as AuthenticatedUser;
    if (actor.role !== 'praktikan') throw new HttpError('FORBIDDEN');
    const { sessionId, latitude, longitude, accuracy = 0, catatan = null } = req.body ?? {};
    if (!isDocumentId(sessionId) || !coordinate(latitude, 90) || !coordinate(longitude, 180)
      || typeof accuracy !== 'number' || !Number.isFinite(accuracy) || accuracy < 0
      || (catatan !== null && (typeof catatan !== 'string' || catatan.length > 120))) {
      throw new HttpError('INVALID_INPUT');
    }

    const result = await db.runTransaction(async (tx) => {
      const sessionRef = db.doc(`sessions/${sessionId}`);
      const attendanceRef = sessionRef.collection('attendances').doc(actor.uid);
      const fineId = `${sessionId}_${actor.uid}`;
      const fineRef = db.doc(`fines/${fineId}`);
      const [sessionSnap, attendance, fine] = await tx.getAll(sessionRef, attendanceRef, fineRef);
      const session = sessionSnap.data();
      if (!session || session.status !== 'open' || session.archived === true) throw new HttpError('ATTENDANCE_NOT_OPEN');
      const { classId, classroom, courseId, labId, lab } = await resolveSessionReferences(tx, db, session);
      if (classroom.aktif === false || classroom.archived === true || lab.aktif !== true) throw new HttpError('ATTENDANCE_NOT_OPEN');
      const member = (await tx.get(db.doc(`classMembers/${classId}_${actor.uid}`))).data();
      if (!member || member.uid !== actor.uid || member.classId !== classId || member.active !== true) throw new HttpError('FORBIDDEN');
      if (attendance.exists) throw new HttpError('ATTENDANCE_DUPLICATE');
      const now = clock();
      const start = wibTime(session.tanggal, session.jamMulai);
      const end = wibTime(session.tanggal, session.jamSelesai);
      const openedAt = session.openedAt?.toMillis?.();
      if (!Number.isFinite(start) || !Number.isFinite(end) || !Number.isFinite(openedAt)
        || now < Math.max(start, openedAt) || now > end) throw new HttpError('ATTENDANCE_NOT_OPEN');
      const { latitude: labLat, longitude: labLng, radiusMeters } = lab;
      if (!coordinate(labLat, 90) || !coordinate(labLng, 180) || typeof radiusMeters !== 'number'
        || !Number.isFinite(radiusMeters) || radiusMeters <= 0 || radiusMeters > 500) throw new HttpError('LAB_UNAVAILABLE');
      const distanceMeters = distanceBetween(latitude, longitude, labLat, labLng);
      if (distanceMeters > radiusMeters) throw new HttpError('ATTENDANCE_OUTSIDE_LAB');

      const grace = session.gracePeriodMinutes;
      const graceMs = (typeof grace === 'number' && grace >= 0 && grace <= 120 ? Math.floor(grace) : 15) * 60_000;
      const deadline = Math.max(start, openedAt) + graceMs;
      const lateMinutes = Math.max(0, Math.ceil((now - deadline) / 60_000));
      const amount = typeof session.lateFineAmount === 'number' && Number.isFinite(session.lateFineAmount)
        && session.lateFineAmount >= 0 ? Math.round(session.lateFineAmount) : 10_000;
      const charged = lateMinutes > 0 && amount > 0;
      const leave = charged && !fine.exists ? (await tx.get(db.doc(`leaveRequests/${fineId}`))).data() : undefined;
      const excused = isApprovedLeaveForSession(leave, sessionId, actor.uid, classId);
      const waktuPresensi = new Date(now).toISOString();
      const fields = {
        waktuPresensi, latitude, longitude, accuracy, distanceMeters, geofenceStatus: 'in_radius',
        catatan: typeof catatan === 'string' && catatan.trim() ? catatan.trim() : null,
        lateStatus: lateMinutes ? 'late' : 'on_time',
        lateMinutes, graceDeadlineAt: new Date(deadline).toISOString(), fineId: charged ? fineId : null,
      };
      tx.create(attendanceRef, { ...fields, uid: actor.uid, sessionId, classId, labId,
        status: 'hadir', recordedAt: FieldValue.serverTimestamp() });
      if (charged && !fine.exists) {
        tx.create(fineRef, {
          id: fineId, uid: actor.uid, sessionId, classId, courseId, labId,
          praktikanNama: member.nama || 'Praktikan', praktikanNim: member.nim || '-',
          labNama: lab.nama || labId, sessionTopik: session.topik || 'Sesi Praktikum',
          sessionTanggal: session.tanggal, attendanceId: attendanceRef.path, waktuPresensi, lateMinutes, amount,
          status: excused ? 'waived' : 'unpaid', latestOrderId: null, paidAt: null,
          createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
        });
        if (!excused) enqueuePaymentEvent(tx, db, 'fine_created', actor.uid, fineId, undefined, labId);
      }
      return { ...fields, id: `pres-${sessionId}-${actor.uid}`, sesiId: sessionId, praktikanId: actor.uid };
    });
    res.status(201).json(result);
  });
}
