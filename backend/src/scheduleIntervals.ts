import { Timestamp } from 'firebase-admin/firestore';

export const days = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];
const minuteMs = 60_000;
const dayMs = 86_400_000;
const wibOffset = 420 * minuteMs;
const clock = /^([01]\d|2[0-3]):[0-5]\d$/;
const iso = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})?$/;

type Weekly = { kind: 'weekly'; day: string; start: number; end: number };
type Dated = { kind: 'dated'; start: number; end: number };
export type Interval = Weekly | Dated;

function minutes(value: unknown) {
  if (typeof value !== 'string' || !clock.test(value)) return null;
  const [hour, minute] = value.split(':').map(Number);
  return hour * 60 + minute;
}

export function scheduleDay(value: unknown) {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase();
  return days.find((day) => day.toLowerCase() === normalized);
}

export function weeklySlot(dayValue: unknown, startValue: unknown, endValue: unknown): Weekly | null {
  const day = scheduleDay(dayValue);
  const start = minutes(startValue);
  const end = minutes(endValue);
  return day && start !== null && end !== null && start < end ? { kind: 'weekly', day, start, end } : null;
}

function datedTime(value: unknown) {
  if (value instanceof Timestamp) return value.toMillis();
  if (typeof value === 'number') return new Date(value).getTime();
  if (typeof value !== 'string') return NaN;
  const match = iso.exec(value);
  if (!match?.[2]) return NaN;
  const midnight = new Date(match[1] + 'T00:00:00Z');
  if (!Number.isFinite(midnight.getTime()) || midnight.toISOString().slice(0, 10) !== match[1]) return NaN;
  return Date.parse(value);
}

export function readInterval(data: Record<string, unknown>): Interval | null {
  const start = datedTime(data.startAt);
  const end = datedTime(data.endAt);
  // Maps gives dated endpoints priority and never falls back from a broken dated pair.
  if (Number.isFinite(start) && Number.isFinite(end) && start < end) return { kind: 'dated', start, end };
  if ([data.startAt, data.endAt].some((value) =>
    value != null && (typeof value !== 'string' || !clock.test(value.trim())))) return null;
  const startClock = data.jamMulai ?? data.startAt;
  const endClock = data.jamSelesai ?? data.endAt;
  return weeklySlot(data.hari, typeof startClock === 'string' ? startClock.trim() : startClock,
    typeof endClock === 'string' ? endClock.trim() : endClock);
}

export function isActiveSchedule(data: Record<string, unknown>) {
  return data.archived !== true && (data.status == null || data.status === 'scheduled' || data.status === 'dijadwalkan');
}

export function isEndedDatedSchedule(data: Record<string, unknown>, interval: Interval | null, now: number) {
  if (interval?.kind === 'dated') return interval.end <= now;
  // Maps parses an offsetless date in device time. Only discard it once it
  // has ended even under the latest possible interpretation.
  if (interval || typeof data.startAt !== 'string' || typeof data.endAt !== 'string') return false;
  const startMatch = iso.exec(data.startAt);
  const endMatch = iso.exec(data.endAt);
  if (!startMatch || !endMatch || startMatch[2] || endMatch[2]) return false;
  const start = datedTime(data.startAt + 'Z');
  const end = datedTime(data.endAt + 'Z');
  return Number.isFinite(start) && Number.isFinite(end) && start < end && end + dayMs <= now;
}

export function overlapDay(a: Interval, b: Interval, now: number): string | undefined {
  if (a.kind === 'weekly' && b.kind === 'weekly') {
    return a.day === b.day && a.start < b.end && b.start < a.end ? a.day : undefined;
  }
  if (a.kind === 'dated' && b.kind === 'dated') {
    const start = Math.max(now, a.start, b.start);
    return start < Math.min(a.end, b.end) ? days[new Date(start + wibOffset).getUTCDay()] : undefined;
  }
  const weekly = a.kind === 'weekly' ? a : b as Weekly;
  const dated = a.kind === 'dated' ? a : b as Dated;
  const start = Math.max(now, dated.start);
  if (start >= dated.end) return;
  const midnight = Math.floor((start + wibOffset) / dayMs) * dayMs;
  const weekday = new Date(midnight).getUTCDay();
  const delta = (days.indexOf(weekly.day) - weekday + 7) % 7;
  let occurrence = midnight + delta * dayMs - wibOffset;
  if (occurrence + weekly.end * minuteMs <= start) occurrence += 7 * dayMs;
  if (occurrence + weekly.start * minuteMs < dated.end) return weekly.day;
}
