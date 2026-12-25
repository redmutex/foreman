// Decides whether new runs may start right now: working hours and spending limits.
import { get, setting } from './db.mjs';
import { dayStart, weekStart, fromLocal, localParts, toSql, timezone } from './time.mjs';

export const spentSince = (date, agentId = null) =>
  get(`SELECT COALESCE(SUM(cost_usd), 0) AS c, COUNT(*) AS n FROM runs WHERE started_at >= ?${agentId ? ' AND agent_id = ?' : ''}`, toSql(date), ...(agentId ? [agentId] : []));

const minutes = (hhmm) => { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m; };

export function inWorkingHours(date = new Date()) {
  const days = setting('work_days').split(',').filter(Boolean).map(Number);
  const p = localParts(date);
  const from = setting('work_start'), to = setting('work_end');
  if (!from && !to) return days.includes(p.dow);
  const a = from ? minutes(from) : 0, b = to ? minutes(to) : 1440, now = p.h * 60 + p.mi;
  if (a === b) return days.includes(p.dow);
  if (a < b) return days.includes(p.dow) && now >= a && now < b;
  if (now >= a) return days.includes(p.dow);              // overnight window, evening part
  return now < b && days.includes((p.dow + 6) % 7);       // early morning belongs to the day it started
}

function nextOpening() {
  const p = localParts(), [h, m] = (setting('work_start') || '00:00').split(':').map(Number);
  for (let i = 0; i < 9; i++) {
    const t = fromLocal(p.y, p.mo, p.d + i, h, m);
    if (t > new Date() && inWorkingHours(new Date(t.getTime() + 1000))) return t;
  }
  return null;
}

const usd = (n) => `$${Number(n).toFixed(2)}`;

// null when runs may start, else { kind, reason, until }.
export function gate() {
  if (!inWorkingHours()) return { kind: 'hours', reason: `Outside working hours (${timezone()})`, until: nextOpening()?.toISOString() ?? null };
  const day = Number(setting('daily_budget')), week = Number(setting('weekly_budget'));
  const p = localParts();
  if (week > 0) {
    const { c } = spentSince(weekStart());
    if (c >= week) return { kind: 'budget', reason: `Weekly limit reached: ${usd(c)} of ${usd(week)}`, until: fromLocal(p.y, p.mo, p.d + 7 - (p.dow + 6) % 7).toISOString() };
  }
  if (day > 0) {
    const { c } = spentSince(dayStart());
    if (c >= day) return { kind: 'budget', reason: `Daily limit reached: ${usd(c)} of ${usd(day)}`, until: fromLocal(p.y, p.mo, p.d + 1).toISOString() };
  }
  return null;
}

export const agentOverBudget = (agent) => agent.daily_budget > 0 && spentSince(dayStart(), agent.id).c >= agent.daily_budget;
