import { HttpError } from './upstream.js';

export const bridgeTimeZone = 'UTC';
const maxMinutes = 44_640;

export function validTimeZone(value) {
  const zone = typeof value === 'string' ? value.trim() : '';
  if (!zone) return 'UTC';
  try {
    Intl.DateTimeFormat('en-US', { timeZone: zone });
    return zone;
  } catch {
    return 'UTC';
  }
}

function parts(ms, timeZone) {
  const out = {};
  for (const part of new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(ms))) if (part.type !== 'literal') out[part.type] = part.value;
  return out;
}

function offsetMs(ms, timeZone) {
  const p = parts(ms, timeZone);
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - ms;
}

function localToUnix(year, month, day, hour, minute, timeZone) {
  const guess = Date.UTC(year, month - 1, day, hour, minute, 0);
  const first = guess - offsetMs(guess, timeZone);
  return Math.floor((guess - offsetMs(first, timeZone)) / 1000);
}

export function formatCatchupStart(unix, timeZone) {
  const p = parts(unix * 1000, validTimeZone(timeZone));
  return `${p.year}-${p.month}-${p.day}:${p.hour}-${p.minute}`;
}

const stamped = /^(\d{4})-(\d{2})-(\d{2})(?:[: T]|-)(\d{2})[:-](\d{2})(?:[:-](\d{2}))?$/;
const compact = /^(\d{4})(\d{2})(\d{2})-(\d{2})(?:-(\d{2}))?$/;

export function parseCatchupStart(value, timeZone = bridgeTimeZone) {
  const raw = String(value || '').trim();
  if (/^\d{9,12}$/.test(raw)) {
    const unix = Number(raw);
    if (unix > 0) return unix;
  }
  const match = stamped.exec(raw) || compact.exec(raw);
  if (!match) throw new HttpError(400, 'Invalid catch-up start time');
  const unix = localToUnix(+match[1], +match[2], +match[3], +match[4], +match[5] || 0, timeZone);
  if (!Number.isFinite(unix) || unix <= 0) throw new HttpError(400, 'Invalid catch-up start time');
  return unix;
}

export function parseCatchupDuration(value, seconds = false) {
  const amount = Number(value);
  if (!Number.isInteger(amount) || amount <= 0) throw new HttpError(400, 'Invalid catch-up duration');
  const minutes = seconds ? Math.max(1, Math.round(amount / 60)) : amount;
  if (minutes > maxMinutes) throw new HttpError(400, 'Invalid catch-up duration');
  return minutes;
}

export function catchupRequest({ start, duration, ext, unixStart = false }) {
  return {
    start: parseCatchupStart(start),
    duration: parseCatchupDuration(duration, unixStart),
    ext: ext === 'm3u8' || ext === 'ts' ? ext : undefined,
  };
}
