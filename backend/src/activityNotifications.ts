import { createHash } from 'node:crypto';
import type { Router } from 'express';
import { FieldValue, Timestamp, type Firestore } from 'firebase-admin/firestore';
import { isDocumentId, requireClassStaff, resolveSessionReferences } from './attendance.ts';
import type { FirebaseIdentityAdapter } from './config/firebaseAdmin.ts';
import { HttpError } from './middleware/errorHandler.ts';
import { verifyFirebaseToken, type AuthenticatedUser } from './middleware/verifyFirebaseToken.ts';
import { isActiveSchedule } from './scheduleIntervals.ts';

export function registerActivityNotifications(api: Router, identity: FirebaseIdentityAdapter, db: Firestore) {
  const authenticate = verifyFirebaseToken(identity);
  api.post('/practicum/activity-notifications', authenticate, async (req, res) => {
    const actor = res.locals.auth as AuthenticatedUser;
    const { type, sessionId: providedSessionId, scheduleId, requestId } = req.body ?? {};
    if (actor.role === 'praktikan') throw new HttpError('FORBIDDEN');
    const eventRef = type === 'leave_decided' && isDocumentId(requestId) ? db.doc(`leaveRequests/${requestId}`)
      : (type === 'session_opened' || type === 'schedule_changed') && isDocumentId(providedSessionId)
        ? db.doc(`sessions/${providedSessionId}`)
        : type === 'schedule_changed' && isDocumentId(scheduleId) ? db.doc(`schedules/${scheduleId}`) : null;
    if (!eventRef) throw new HttpError('INVALID_INPUT');
    const count = await db.runTransaction(async (tx) => {
      const snap = await tx.get(eventRef);
      const record = snap.data();
      if (!record) throw new HttpError('NOT_FOUND');
      const leave = type === 'leave_decided' ? record : null;
      if (leave && (!isDocumentId(leave.sessionId) || !isDocumentId(leave.uid)
        || requestId !== `${leave.sessionId}_${leave.uid}` || leave.reviewedBy !== actor.uid
        || !['approved', 'rejected'].includes(leave.status))) throw new HttpError('FORBIDDEN');
      const subject = leave ? (await tx.get(db.doc(`sessions/${leave.sessionId}`))).data() : record;
      if (!subject) throw new HttpError('NOT_FOUND');
      const { classId, classroom, labId, lab } = await resolveSessionReferences(tx, db, subject);
      await requireClassStaff(tx, db, actor, classId, classroom);
      if (leave && leave.classId !== classId) throw new HttpError('FORBIDDEN');
      if (!leave && (classroom.archived === true || classroom.aktif === false || lab.aktif !== true
        || subject.archived === true || (type === 'session_opened' && subject.status !== 'open')
        || (eventRef.parent.id === 'schedules' && !isActiveSchedule(subject)))) {
        throw new HttpError('ATTENDANCE_NOT_OPEN');
      }
      const recipients = leave ? [leave.uid as string] : [...new Set((await tx.get(
        db.collection('classMembers').where('classId', '==', classId).where('active', '==', true),
      )).docs.flatMap((row) => {
        const uid = row.get('uid');
        return isDocumentId(uid) && row.id === `${classId}_${uid}` ? [uid] : [];
      }))];
      const version = type === 'session_opened' ? record.openedAt : type === 'schedule_changed' ? snap.updateTime : record.reviewedAt;
      if (!(version instanceof Timestamp)) throw new HttpError('INVALID_INPUT');
      const auditRefs = recipients.map((uid) => db.doc('notifications/' + type + '_'
        + createHash('sha256').update(JSON.stringify([eventRef.path, version.seconds, version.nanoseconds, uid])).digest('hex')));
      const existing = auditRefs.length ? await tx.getAll(...auditRefs) : [];
      const title = type === 'session_opened' ? 'Sesi Praktikum Dibuka' : type === 'schedule_changed'
        ? 'Perubahan Jadwal Praktikum' : leave?.status === 'approved' ? 'Pengajuan Izin Disetujui' : 'Pengajuan Izin Ditolak';
      const topic = typeof subject.topik === 'string' ? subject.topik : 'Praktikum';
      const body = type === 'session_opened' ? `${topic} — Silakan lakukan presensi di ${lab.nama ?? labId}.`
        : type === 'schedule_changed' ? `${topic} — ${lab.nama ?? labId}, ${subject.tanggal ?? subject.hari ?? ''} ${subject.jamMulai ?? ''}–${subject.jamSelesai ?? ''}`
          : typeof leave?.reviewNote === 'string' && leave.reviewNote ? leave.reviewNote : `Keputusan izin untuk sesi ${topic} telah diperbarui.`;
      let queued = 0;
      for (const [index, ref] of auditRefs.entries()) {
        if (existing[index].exists) continue;
        const recipientUid = recipients[index];
        const data = { type, classId, notificationId: ref.id, recipientUid,
          ...(leave ? { screen: 'izin', requestId, sessionId: leave.sessionId }
            : eventRef.parent.id === 'schedules' ? { screen: 'jadwal', scheduleId: eventRef.id }
              : { screen: type === 'session_opened' ? 'presensi' : 'sesi', sessionId: eventRef.id }),
        };
        const payload = { recipientUid, type, title, body, data, classId, labId };
        tx.create(ref, { ...payload, status: 'queued', createdAt: FieldValue.serverTimestamp() });
        tx.create(db.doc(`notificationOutbox/${ref.id}`), { ...payload, state: 'queued', nextAt: Timestamp.now() });
        queued++;
      }
      return queued;
    });
    res.json({ queued: count });
  });

  // Recipients receive a projection of their inbox. Delivery audit stays staff-only.
  api.get('/practicum/notification-inbox', authenticate, async (_req, res) => {
    const actor = res.locals.auth as AuthenticatedUser;
    const records = await db.collection('notifications').where('recipientUid', '==', actor.uid).get();
    res.json(records.docs.map((doc) => {
      const item = doc.data();
      const data = item.data ?? {};
      return {
        id: doc.id, recipientUid: actor.uid, type: item.type, title: item.title, body: item.body, status: item.status,
        createdAt: item.createdAt instanceof Timestamp ? item.createdAt.toDate().toISOString() : item.createdAt,
        data: { screen: data.screen, sessionId: data.sessionId, classId: data.classId,
          scheduleId: data.scheduleId, requestId: data.requestId, fineId: data.fineId, orderId: data.orderId },
      };
    }));
  });
}
