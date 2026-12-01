import type { ErrorRequestHandler } from 'express';

const errors = {
  INVALID_INPUT: { status: 400, message: 'Invalid request.' },
  ATTENDANCE_OUTSIDE_LAB: { status: 403, message: 'Presensi ditolak: lokasi berada di luar radius laboratorium.' },
  ATTENDANCE_NOT_OPEN: { status: 409, message: 'Presensi ditolak: sesi tidak dibuka atau berada di luar jadwal.' },
  ATTENDANCE_DUPLICATE: { status: 409, message: 'Anda sudah tercatat hadir pada sesi ini.' },
  LEAVE_ALREADY_DECIDED: { status: 409, message: 'Pengajuan telah diputuskan sebelumnya.' },
  SCHEDULE_CONFLICT: { status: 409, message: 'Jadwal bentrok. Laboratorium sudah digunakan pada sebagian atau seluruh slot tersebut.' },
  SCHEDULE_CLASS_CONFLICT: { status: 409, message: 'Jadwal bentrok. Kelas sudah memiliki jadwal pada sebagian atau seluruh slot tersebut.' },
  SCHEDULE_CLASS_FORBIDDEN: { status: 403, message: 'Kelas tidak termasuk penugasan Asprak yang terverifikasi.' },
  SCHEDULE_LAB_FORBIDDEN: { status: 403, message: 'Laboratorium tidak termasuk penugasan Asprak yang terverifikasi.' },
  SCHEDULE_LEGACY_UNRESOLVED: { status: 409, message: 'Slot belum dapat diverifikasi. Hubungi Aslab untuk memeriksa jadwal lama yang mungkin bertabrakan.' },
  SCHEDULE_LAB_REQUIRED: { status: 409, message: 'Pilih laboratorium yang terdaftar dan sesuai dengan kelas serta mata kuliah.' },
  SCHEDULE_LAB_IN_USE: { status: 409, message: 'Laboratorium jadwal tidak dapat dipindah karena sudah dirujuk oleh sesi di laboratorium lain.' },
  SCHEDULE_DATED_EDIT: { status: 409, message: 'Slot jadwal lama tidak dapat diubah lewat formulir jadwal mingguan. Hubungi Aslab.' },
  SCHEDULE_NOT_FOUND: { status: 404, message: 'Jadwal tidak tersedia untuk akun ini.' },
  SCHEDULE_WRITES_DISABLED: { status: 503, message: 'Penyimpanan jadwal belum dibuka. Hubungi pengelola praktikum.' },
  PAYMENT_CONFLICT: { status: 409, message: 'This fine cannot start a new payment.' },
  PAYMENT_INITIALIZING: { status: 409, message: 'The active order is being reconciled.' },
  PAYMENT_UNAVAILABLE: { status: 503, message: 'Payment provider is temporarily unavailable.' },
  INVALID_JSON: { status: 400, message: 'Request body must contain valid JSON.' },
  UNAUTHENTICATED: { status: 401, message: 'A valid Firebase ID token is required.' },
  FORBIDDEN: { status: 403, message: 'This account does not have access.' },
  COURSE_FORBIDDEN: { status: 403, message: 'This account cannot manage the requested course.' },
  COURSE_NOT_FOUND: { status: 404, message: 'The managed course could not be found.' },
  COURSE_INACTIVE: { status: 409, message: 'The managed course is inactive.' },
  LAB_UNAVAILABLE: { status: 404, message: 'The laboratory is unavailable in the requested course.' },
  LAB_INACTIVE: { status: 409, message: 'The laboratory is inactive.' },
  CLASS_UNAVAILABLE: { status: 404, message: 'The class is unavailable in the requested course.' },
  CLASS_INVALID: { status: 409, message: 'The class is inactive, archived, or has an invalid course reference.' },
  NOT_FOUND: { status: 404, message: 'Route not found.' },
  PAYLOAD_TOO_LARGE: { status: 413, message: 'Request body exceeds the size limit.' },
  UNSUPPORTED_BODY: { status: 415, message: 'Request body encoding is not supported.' },
  INTERNAL_ERROR: { status: 500, message: 'An unexpected server error occurred.' },
};

type ErrorCode = keyof typeof errors;

export class HttpError extends Error {
  constructor(code: ErrorCode) {
    super(errors[code].message);
    this.code = code;
  }

  readonly code: ErrorCode;
}

function errorCode(error: unknown): ErrorCode {
  if (error instanceof HttpError) return error.code;
  if (typeof error === 'object' && error !== null && 'type' in error) {
    switch (error.type) {
      case 'entity.parse.failed':
      case 'request.size.invalid':
      case 'request.aborted':
        return 'INVALID_JSON';
      case 'entity.too.large':
        return 'PAYLOAD_TOO_LARGE';
      case 'charset.unsupported':
      case 'encoding.unsupported':
        return 'UNSUPPORTED_BODY';
    }
  }
  return 'INTERNAL_ERROR';
}

export const errorHandler: ErrorRequestHandler = (error: unknown, _req, res, next) => {
  if (res.headersSent) {
    next(new Error('Failed while sending response.'));
    return;
  }

  const code = errorCode(error);
  const { status, message } = errors[code];
  if (status === 401) res.set('WWW-Authenticate', 'Bearer');
  res.status(status).json({ error: { code, message, requestId: res.get('X-Request-Id') } });
};
