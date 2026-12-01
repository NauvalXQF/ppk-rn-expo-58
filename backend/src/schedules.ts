import type { Router } from 'express';
import { FieldValue, type DocumentData, type Firestore } from 'firebase-admin/firestore';
import type { FirebaseIdentityAdapter } from './config/firebaseAdmin.ts';
import { HttpError } from './middleware/errorHandler.ts';
import { verifyFirebaseToken, type AuthenticatedUser } from './middleware/verifyFirebaseToken.ts';
import { requireLabStaff } from './attendance.ts';

import { isActiveSchedule, isEndedDatedSchedule, overlapDay, readInterval, scheduleDay, weeklySlot, type Interval } from './scheduleIntervals.ts';

function documentId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 512 &&
    !value.includes('/') && value !== '.' && value !== '..' && !/^__.*__$/.test(value);
}

type Records = ReadonlyMap<string, DocumentData>;

function laboratoryId(data: DocumentData, classes: Records, laboratories: Records) {
  const classId = data.classId ?? data.kelasId;
  const classroom = classes.get(classId);
  const explicitLab = data.labId === '' ? undefined : data.labId;
  const classLab = classroom?.labId;
  const labId = explicitLab ?? classLab;
  if (!documentId(labId)) return null;
  const courseId = data.praktikumId ?? classroom?.praktikumId;
  return documentId(courseId) && classroom?.praktikumId === courseId
    && laboratories.get(labId)?.courseId === courseId ? labId : null;
}

export function auditScheduleRecords(schedules: Records, classes: Records, laboratories: Records, now = Date.now()) {
  const unresolved: { id: string; reasons: string[] }[] = [];
  const conflicts: ({ ids: [string, string]; day: string } &
    ({ labId: string } | { classId: string }))[] = [];
  const active: { id: string; labId: string | null; classId?: string; interval: Interval }[] = [];
  let activeCount = 0;
  const inheritedLabIds: string[] = [];
  for (const [id, data] of schedules) {
    if (!isActiveSchedule(data)) continue;
    const time = readInterval(data);
    if (isEndedDatedSchedule(data, time, now)) continue;
    activeCount++;
    const labId = laboratoryId(data, classes, laboratories);
    const candidateClass = data.classId ?? data.kelasId;
    const classId = documentId(candidateClass) && classes.has(candidateClass) ? candidateClass : undefined;
    if (!time || !labId || !classId) {
      unresolved.push({ id, reasons: [...(!time ? ['INVALID_SLOT'] : []), ...(!labId ? ['UNVERIFIED_LAB'] : []),
        ...(!classId ? ['UNVERIFIED_CLASS'] : [])] });
    }
    if (!time) continue;
    if (labId && !data.labId) inheritedLabIds.push(id);
    for (const other of active) {
      const sameLab = labId && other.labId === labId;
      const sameClass = classId && other.classId === classId;
      if (!sameLab && !sameClass) continue;
      const day = overlapDay(time, other.interval, now);
      if (!day) continue;
      if (sameLab) conflicts.push({ ids: [other.id, id], labId, day });
      if (sameClass) conflicts.push({ ids: [other.id, id], classId, day });
    }
    active.push({ id, labId, classId, interval: time });
  }
  return { activeCount, unresolved, conflicts, inheritedLabIds };
}

function requiredText(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.length > 512) throw new HttpError('INVALID_INPUT');
  return value.trim();
}

export async function writeSchedule(db: Firestore, actor: AuthenticatedUser, input: unknown) {
  if (actor.role !== 'aslab' && actor.role !== 'asprak') throw new HttpError('FORBIDDEN');
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError('INVALID_INPUT');
  const body = input as Record<string, unknown>;
  const archive = body.action === 'archive';
  if (!archive && body.action !== 'save') throw new HttpError('INVALID_INPUT');
  const allowedFields = archive ? ['action', 'id'] : [
    'action', 'id', 'classId', 'labId', 'hari', 'jamMulai', 'jamSelesai', 'topik',
  ];
  if (Object.keys(body).some((field) => !allowedFields.includes(field))) throw new HttpError('INVALID_INPUT');
  if ((archive || body.id !== undefined) && !documentId(body.id)) throw new HttpError('INVALID_INPUT');
  const schedules = db.collection('schedules');
  const ref = typeof body.id === 'string' ? schedules.doc(body.id) : schedules.doc();
  const coordination = db.doc('scheduleCoordination/writes');

  return db.runTransaction(async (tx) => {
    // Reading and writing the same coordination document serializes creates, moves and archives.
    await tx.get(coordination);
    const profile = (await tx.get(db.collection('users').doc(actor.uid))).data();
    const currentRole = profile?.role === 'asisten' ? 'asprak' : profile?.role;
    if (profile?.uid !== actor.uid || currentRole !== actor.role) throw new HttpError('FORBIDDEN');
    const snapshot = await tx.get(ref);
    const current = snapshot.data();
    const classId = body.id !== undefined ? current?.classId ?? current?.kelasId : body.classId;
    if (!documentId(classId)) throw new HttpError(body.id === undefined ? 'INVALID_INPUT' : 'SCHEDULE_NOT_FOUND');
    const classroom = (await tx.get(db.doc(`classes/${classId}`))).data();
    const courseId = classroom?.praktikumId;
    if (!documentId(courseId) || (current?.praktikumId !== undefined && current.praktikumId !== courseId)) {
      throw new HttpError('CLASS_INVALID');
    }
    const course = (await tx.get(db.doc(`courses/${courseId}`))).data();
    if (!course) throw new HttpError('COURSE_NOT_FOUND');
    async function requireAssignedLab(labId: unknown) {
      if (actor.role !== 'asprak') return;
      if (!documentId(labId)) throw new HttpError('SCHEDULE_LAB_FORBIDDEN');
      const lab = (await tx.get(db.doc(`laboratories/${labId}`))).data();
      if (!lab || lab.courseId !== courseId) throw new HttpError('SCHEDULE_LAB_FORBIDDEN');
      try {
        await requireLabStaff(tx, db, actor, labId, lab);
        const assignment = (await tx.get(db.doc(`labAssignments/${labId}_${actor.uid}`))).data();
        if (assignment?.labId !== labId) throw new HttpError('FORBIDDEN');
      } catch (error) {
        if (error instanceof HttpError && error.code === 'FORBIDDEN') throw new HttpError('SCHEDULE_LAB_FORBIDDEN');
        throw error;
      }
    }
    if (current) await requireAssignedLab(current.labId || classroom?.labId);
    if (archive) {
      const interval = current && readInterval(current);
      if (!current || current.classId !== classId || current.praktikumId !== courseId
        || typeof current.ruang !== 'string' || typeof current.topik !== 'string' || !interval) {
        throw new HttpError('INVALID_INPUT');
      }
      if (interval.kind === 'weekly') {
        const fields = ['classId', 'praktikumId', 'hari', 'jamMulai', 'jamSelesai', 'startAt', 'endAt',
          'ruang', 'labId', 'topik', 'archived', 'createdBy', 'createdAt', 'updatedAt'];
        if (Object.keys(current).some((field) => !fields.includes(field))
          || !weeklySlot(current.hari, current.jamMulai, current.jamSelesai)
          || (Object.hasOwn(current, 'startAt') && current.startAt !== current.jamMulai)
          || (Object.hasOwn(current, 'endAt') && current.endAt !== current.jamSelesai)) {
          throw new HttpError('INVALID_INPUT');
        }
      }
      if (Object.hasOwn(current, 'labId')) {
        if (!documentId(current.labId)
          || (await tx.get(db.doc(`laboratories/${current.labId}`))).data()?.courseId !== courseId) {
          throw new HttpError('SCHEDULE_LAB_REQUIRED');
        }
      }
      if (actor.role === 'asprak' && !Object.hasOwn(current, 'labId')
        && (await tx.get(db.doc(`laboratories/${classroom?.labId}`))).data()?.courseId !== courseId) {
        throw new HttpError('SCHEDULE_LAB_FORBIDDEN');
      }
      if (current?.archived !== true) {
        tx.update(ref, { archived: true, updatedAt: FieldValue.serverTimestamp() });
        tx.set(coordination, { updatedAt: FieldValue.serverTimestamp() });
      }
      return { id: ref.id };
    }
    if (current?.archived === true) throw new HttpError('SCHEDULE_NOT_FOUND');
    if (body.classId !== classId) throw new HttpError('INVALID_INPUT');
    if (classroom?.archived === true || classroom?.aktif === false) throw new HttpError('CLASS_INVALID');
    if (course.aktif !== true) throw new HttpError('COURSE_INACTIVE');
    const storedInterval = current && readInterval(current);
    const time = weeklySlot(body.hari, body.jamMulai, body.jamSelesai);
    const topik = requiredText(body.topik);
    const sameWeekly = time && storedInterval?.kind === 'weekly' && time.day === storedInterval.day
      && time.start === storedInterval.start && time.end === storedInterval.end;
    const sameDatedFields = storedInterval?.kind === 'dated' && body.hari === current?.hari
      && body.jamMulai === current?.jamMulai && body.jamSelesai === current?.jamSelesai;
    const labId = body.labId ?? (current?.labId || classroom?.labId);
    if (!documentId(labId)) {
      throw new HttpError('SCHEDULE_LAB_REQUIRED');
    }
    await requireAssignedLab(labId);
    const lab = (await tx.get(db.doc(`laboratories/${labId}`))).data();
    if (lab?.courseId !== courseId || lab.aktif !== true || typeof lab.nama !== 'string' || !lab.nama.trim()) {
      throw new HttpError('SCHEDULE_LAB_REQUIRED');
    }
    const result = {
      id: ref.id, kelasId: classId, praktikumId: courseId, asistenId: current?.createdBy ?? actor.uid,
      labId, hari: time?.day ?? body.hari, jamMulai: body.jamMulai, jamSelesai: body.jamSelesai, ruang: lab.nama, topik,
    };
    if (current && time && ((sameWeekly && body.labId === undefined)
      || (sameDatedFields && current.labId === labId))) {
      const updatedAt = FieldValue.serverTimestamp();
      tx.update(ref, { topik, updatedAt });
      tx.set(coordination, { updatedAt });
      return { ...result, ruang: current.ruang || lab.nama };
    }
    if (current && storedInterval?.kind !== 'weekly') throw new HttpError('SCHEDULE_DATED_EDIT');
    if (!time) throw new HttpError('INVALID_INPUT');
    if (current && current.labId !== labId) {
      const sessions = await tx.get(db.collection('sessions').where('scheduleId', '==', ref.id));
      if (sessions.docs.some((session) => {
        const data = session.data();
        return (Object.hasOwn(data, 'labId') ? data.labId : classroom?.labId) !== labId;
      })) {
        throw new HttpError('SCHEDULE_LAB_IN_USE');
      }
    }
    const [allSchedules, allClasses, allLabs] = await Promise.all([
      tx.get(schedules), tx.get(db.collection('classes')), tx.get(db.collection('laboratories')),
    ]);
    const classes = new Map(allClasses.docs.map((item) => [item.id, item.data()]));
    const laboratories = new Map(allLabs.docs.map((item) => [item.id, item.data()]));
    let unresolved = false;
    let labConflict = false;
    const now = Date.now();
    for (const existing of allSchedules.docs) {
      const data = existing.data();
      if (existing.id === ref.id || !isActiveSchedule(data)) continue;
      const otherTime = readInterval(data);
      if (isEndedDatedSchedule(data, otherTime, now)) continue;
      if (otherTime && !overlapDay(time, otherTime, now)) continue;
      // Invalid clock-only legacy data can still be ruled out on a different known day.
      if (!otherTime && [data.startAt, data.endAt].every((value) =>
        value == null || (typeof value === 'string' && /^\d{2}:\d{2}$/.test(value.trim())))
        && scheduleDay(data.hari) && scheduleDay(data.hari) !== time.day) continue;
      const otherLab = laboratoryId(data, classes, laboratories);
      const sameClass = (data.classId ?? data.kelasId) === classId;
      if (otherTime && sameClass) throw new HttpError('SCHEDULE_CLASS_CONFLICT');
      if (!sameClass && otherLab && otherLab !== labId) continue;
      if (otherLab && otherTime) labConflict = true;
      unresolved = true;
    }
    if (labConflict) throw new HttpError('SCHEDULE_CONFLICT');
    if (unresolved) throw new HttpError('SCHEDULE_LEGACY_UNRESOLVED');
    const data = {
      classId, praktikumId: courseId, labId, hari: time.day,
      jamMulai: body.jamMulai as string, jamSelesai: body.jamSelesai as string,
      startAt: body.jamMulai, endAt: body.jamSelesai, ruang: lab.nama, topik, archived: false,
      updatedAt: FieldValue.serverTimestamp(),
    };
    if (current) tx.update(ref, data);
    else tx.create(ref, { ...data, createdBy: actor.uid, createdAt: data.updatedAt });
    tx.set(coordination, { updatedAt: data.updatedAt });
    return result;
  });
}

export function registerSchedules(api: Router, identity: FirebaseIdentityAdapter, db: Firestore, enabled: boolean) {
  // Reduce lock contention within this process. The Firestore transaction
  // still enforces the constraint between separate backend instances.
  let pending: Promise<unknown> = Promise.resolve();
  api.post('/practicum/schedules', verifyFirebaseToken(identity), async (req, res) => {
    const actor = res.locals.auth as AuthenticatedUser;
    if (actor.role === 'praktikan') throw new HttpError('FORBIDDEN');
    if (req.body?.action === 'classes') {
      if (actor.role !== 'asprak' || Object.keys(req.body).length !== 1) throw new HttpError('FORBIDDEN');
      const assignments = await db.collection('labAssignments').where('uid', '==', actor.uid).get();
      const courses = new Set<string>();
      const physicalLabs = new Map<string, string>();
      const schedulingLabIds = new Set<string>();
      await Promise.all(assignments.docs.map(async (item) => {
        const data = item.data();
        const linkedClass = data.labId === undefined && documentId(data.classId)
          ? (await db.doc(`classes/${data.classId}`).get()).data() : undefined;
        const labId = data.labId ?? linkedClass?.labId;
        if (data.active !== true || !documentId(labId) || item.id !== `${labId}_${actor.uid}`) return;
        const lab = (await db.doc(`laboratories/${labId}`).get()).data();
        if (lab?.aktif === true && documentId(lab.courseId)
          && (!linkedClass || linkedClass.praktikumId === lab.courseId)
          && (data.courseId === undefined || data.courseId === lab.courseId)) {
          physicalLabs.set(labId, lab.courseId);
          courses.add(lab.courseId);
          if (data.labId === labId) schedulingLabIds.add(labId);
        }
      }));
      const classes = await Promise.all([...courses].map(async (courseId) => {
        const snapshot = await db.collection('classes').where('praktikumId', '==', courseId).get();
        return snapshot.docs.flatMap((item) => {
          const data = item.data();
          return data.archived === true || data.aktif === false ? [] : [{
            id: item.id, nama: String(data.nama ?? data.name ?? item.id), praktikumId: courseId,
            ...(typeof data.praktikumNama === 'string' ? { courseName: data.praktikumNama } : {}),
          }];
        });
      }));
      const legacyScheduleLabs: Record<string, string> = Object.create(null);
      const legacySessionLabs: Record<string, string> = Object.create(null);
      const sessionScopes: { id: string; classId: string; labId: string }[] = [];
      const rosterClasses = new Map<string, Set<string>>();
      const classReads = new Map<string, Promise<DocumentData | undefined>>();
      function readClass(classId: string) {
        const existing = classReads.get(classId);
        if (existing) return existing;
        const request = db.doc(`classes/${classId}`).get().then((snapshot) => snapshot.data());
        classReads.set(classId, request);
        return request;
      }
      function addRosterClass(classId: string, courseId: string) {
        const classCourses = rosterClasses.get(classId) ?? new Set<string>();
        classCourses.add(courseId);
        rosterClasses.set(classId, classCourses);
      }
      await Promise.all([...physicalLabs].map(async ([labId, courseId]) => {
        const linked = await db.collection('classes').where('labId', '==', labId).get();
        await Promise.all(linked.docs.filter((item) => item.data().praktikumId === courseId).map(async (kelas) => {
          if (kelas.data().archived !== true) addRosterClass(kelas.id, courseId);
          const [schedules, sessions] = await Promise.all(['schedules', 'sessions'].map((collection) =>
            db.collection(collection).where('classId', '==', kelas.id).get()));
          for (const item of schedules.docs) {
            const data = item.data();
            if ((data.labId == null || data.labId === '') && data.archived !== true && (data.praktikumId ?? courseId) === courseId) legacyScheduleLabs[item.id] = labId;
          }
          for (const item of sessions.docs) {
            const data = item.data();
            if ((data.labId != null && data.labId !== '') || (data.courseId ?? courseId) !== courseId || (data.praktikumId ?? courseId) !== courseId) continue;
            legacySessionLabs[item.id] = labId;
            sessionScopes.push({ id: item.id, classId: kelas.id, labId });
            if (data.archived !== true) addRosterClass(kelas.id, courseId);
          }
        }));
      }));
      await Promise.all([...physicalLabs].map(async ([labId, courseId]) => {
        const [sessions, schedules] = await Promise.all(['sessions', 'schedules'].map((collection) =>
          db.collection(collection).where('labId', '==', labId).get()));
        for (const item of schedules.docs) {
          const data = item.data();
          if (data.archived !== true && data.praktikumId === courseId && documentId(data.classId)) addRosterClass(data.classId, courseId);
        }
        await Promise.all(sessions.docs.map(async (session) => {
          const data = session.data();
          if (!documentId(data.classId) || (data.praktikumId ?? courseId) !== courseId || (data.courseId ?? courseId) !== courseId
            || (await readClass(data.classId))?.praktikumId !== courseId) return;
          sessionScopes.push({ id: session.id, classId: data.classId, labId });
          if (data.archived !== true) {
            addRosterClass(data.classId, courseId);
          }
        }));
      }));
      const rosters = await Promise.all([...rosterClasses].map(async ([classId, classCourses]) => {
        const classroom = await readClass(classId);
        if (!classroom || classroom.archived === true || classroom.aktif === false || !classCourses.has(classroom.praktikumId)) return [];
        const members = await db.collection('classMembers').where('classId', '==', classId).get();
        return members.docs.flatMap((item) => {
          const data = item.data();
          return data.active === true && documentId(data.uid) && item.id === `${classId}_${data.uid}` ? [{
            id: data.uid, peran: 'praktikan', kelasId: classId,
            nama: String(data.nama ?? data.uid), nim: String(data.nim ?? '-'),
          }] : [];
        });
      }));
      res.json({ classes: classes.flat(), legacySchedules: Object.keys(legacyScheduleLabs),
        legacySessions: Object.keys(legacySessionLabs), legacyScheduleLabs, legacySessionLabs,
        members: rosters.flat(), sessionScopes, labIds: [...physicalLabs.keys()].sort(),
        schedulingLabIds: [...schedulingLabIds].sort() });
      return;
    }
    if (!enabled) throw new HttpError('SCHEDULE_WRITES_DISABLED');
    const write = pending.then(() => writeSchedule(db, actor, req.body));
    pending = write.catch(() => undefined);
    res.json(await write);
  });
}
