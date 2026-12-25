// Wall-clock helpers in the configured time zone.
import { setting } from './db.mjs';

export const timezone = () => setting('timezone') || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

export function localParts(date = new Date(), tz = timezone()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric',
    hour: 'numeric', minute: 'numeric', second: 'numeric' }).formatToParts(date).map(x => [x.type, Number(x.value)]));
  return { y: p.year, mo: p.month, d: p.day, h: p.hour, mi: p.minute, s: p.second, dow: new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay() };
}

export function offsetMs(date, tz = timezone()) {
  const p = localParts(date, tz);
  return Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s) - Math.floor(date.getTime() / 1000) * 1000;
}

// Local wall time → UTC Date. Day/month overflow is fine (d = 32 rolls over). A time skipped by DST moves forward.
export function fromLocal(y, mo, d, h = 0, mi = 0, tz = timezone()) {
  const wall = Date.UTC(y, mo - 1, d, h, mi);
  let t = wall - offsetMs(new Date(wall), tz);
  t = wall - offsetMs(new Date(t), tz);
  return new Date(t);
}

export const toSql = (date) => date.toISOString().slice(0, 19).replace('T', ' ');
export const fromSql = (s) => new Date(s.replace(' ', 'T') + 'Z');

export function dayStart(daysAgo = 0) { const p = localParts(); return fromLocal(p.y, p.mo, p.d - daysAgo); }
export function weekStart() { return dayStart((localParts().dow + 6) % 7); }   // Monday
