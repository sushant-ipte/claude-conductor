import { db, getSetting } from '../db.js';
import { emit } from '../events.js';
import { log } from '../logger.js';
import { createTask } from '../tasks.js';
import { runGroup } from '../projects/groups.js';

// ---------------------------------------------------------------------------
// Schedules:
//  - 5-field cron "min hour dom mon dow" (*, */n, a-b, a-b/n, lists, numbers)
//  - @hourly / @daily / @weekly / @monthly and every:<seconds> (intervals)
// Optional active window [starts_at, ends_at] and backfill of missed runs.
// ---------------------------------------------------------------------------

function matchField(field, value, min, max) {
  if (field === '*') return true;
  for (const part of field.split(',')) {
    if (part.includes('/')) {
      const [range, stepStr] = part.split('/');
      const step = Number(stepStr);
      const [lo, hi] = range === '*' ? [min, max] : range.includes('-')
        ? range.split('-').map(Number) : [Number(range), max];
      for (let v = lo; v <= hi; v += step) if (v === value) return true;
    } else if (part.includes('-')) {
      const [lo, hi] = part.split('-').map(Number);
      if (value >= lo && value <= hi) return true;
    } else if (Number(part) === value) return true;
  }
  return false;
}

const FIELD_RANGES = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 6]];

/** True if `expr` is a syntactically valid 5-field cron with in-range values. */
export function validCronExpr(expr) {
  const parts = String(expr || '').trim().split(/\s+/);
  if (parts.length !== 5) return false;
  return parts.every((f, i) => {
    const [min, max] = FIELD_RANGES[i];
    const inRange = (n) => /^\d+$/.test(n) && +n >= min && +n <= max;
    return f.split(',').every((part) => {
      const [range, step] = part.split('/');
      if (step !== undefined && !(/^\d+$/.test(step) && +step > 0)) return false;
      if (range === '*') return true;
      if (range.includes('-')) {
        const [a, b] = range.split('-');
        return inRange(a) && inRange(b) && +a <= +b;
      }
      return inRange(range);
    });
  });
}

// A bare 'YYYY-MM-DD' is a LOCAL day boundary (end bound inclusive of the whole day).
function parseBound(s, endOfDay) {
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return new Date(s + (endOfDay ? 'T23:59:59.999' : 'T00:00:00.000'));
  const d = new Date(String(s).replace(' ', 'T'));
  return Number.isNaN(d.getTime()) ? null : d;
}

// True if `now` is inside the cron's optional window. Gates AUTOMATIC firing only.
export function withinWindow(cron, now) {
  const start = parseBound(cron.starts_at, false);
  const end = parseBound(cron.ends_at, true);
  if (start && now < start) return false;
  if (end && now > end) return false;
  return true;
}

export function cronMatches(expr, date) {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return false;
  const [mi, ho, dom, mo, dow] = parts;
  return matchField(mi, date.getMinutes(), 0, 59)
    && matchField(ho, date.getHours(), 0, 23)
    && matchField(dom, date.getDate(), 1, 31)
    && matchField(mo, date.getMonth() + 1, 1, 12)
    && matchField(dow, date.getDay(), 0, 6);
}

const PERIODS = { '@hourly': 3600e3, '@daily': 86400e3, '@weekly': 604800e3, '@monthly': 2592000e3 };
export function isInterval(s) { return !!PERIODS[s] || /^every:\d+$/.test(s || ''); }
export function periodMs(s) {
  if (PERIODS[s]) return PERIODS[s];
  const m = /^every:(\d+)$/.exec(s || '');
  return m ? +m[1] * 1000 : null;
}
// SQLite datetime('now') is UTC without a zone marker.
function parseDbTime(t) { return t ? new Date(t.replace(' ', 'T') + 'Z').getTime() : 0; }

export function intervalDue(cron, now) {
  const p = periodMs(cron.schedule);
  if (!p) return false;
  return now.getTime() - parseDbTime(cron.last_run) >= p;
}

/**
 * How many times an interval cron should fire now. Pure.
 *  never run -> 1 (no backfill from the epoch); not due -> 0;
 *  backfill off -> 1 (coalesce missed periods); on -> one per missed period, capped.
 */
export function intervalPlan(cron, now, cap = Infinity) {
  const p = periodMs(cron.schedule);
  if (!p) return { runs: 0, dropped: 0 };
  const last = parseDbTime(cron.last_run);
  if (!last) return { runs: 1, dropped: 0 };
  const elapsed = now.getTime() - last;
  if (elapsed < p) return { runs: 0, dropped: 0 };
  if (!cron.backfill) return { runs: 1, dropped: 0 };
  const missed = Math.floor(elapsed / p);
  const runs = Math.min(missed, cap);
  return { runs, dropped: missed - runs };
}

/**
 * Catch-up for fixed-time crons (e.g. "0 7 * * *") missed while the machine was
 * off or asleep. With backfill on: due if the most recent scheduled occurrence at
 * or before `now` is newer than last_run. Missed occurrences coalesce into one.
 */
export function cronCatchupDue(cron, now) {
  if (!cron.backfill || isInterval(cron.schedule)) return false;
  if (cron.schedule.trim().split(/\s+/).length !== 5) return false;
  const last = parseDbTime(cron.last_run);
  const cap = 366 * 24 * 60; // walk back at most ~1 year of minutes
  const d = new Date(now.getTime());
  d.setSeconds(0, 0);
  for (let i = 0; i < cap; i++) {
    if (cronMatches(cron.schedule, d)) return d.getTime() > last;
    d.setMinutes(d.getMinutes() - 1);
  }
  return false;
}

// Sort key so jobs due in the same tick enqueue earliest-scheduled first.
export function scheduledMinuteOfDay(cron, now) {
  if (isInterval(cron.schedule)) return 24 * 60 + 1;
  const parts = (cron.schedule || '').trim().split(/\s+/);
  if (parts.length !== 5) return 24 * 60 + 2;
  const [mi, ho] = parts;
  const h = /^\d+$/.test(ho) ? Number(ho) : now.getHours();
  const m = /^\d+$/.test(mi) ? Number(mi) : now.getMinutes();
  return h * 60 + m;
}

export function validateSchedule(s) {
  if (isInterval(s)) return true;
  if (!validCronExpr(s)) throw new Error(`Invalid schedule: ${s}`);
  return true;
}

export function validateWindow(startsAt, endsAt) {
  const s = parseBound(startsAt, false);
  const e = parseBound(endsAt, true);
  if (startsAt && !s) throw new Error(`Invalid start date: ${startsAt}`);
  if (endsAt && !e) throw new Error(`Invalid end date: ${endsAt}`);
  if (s && e && s > e) throw new Error(`Start date (${startsAt}) is after end date (${endsAt})`);
  return true;
}

const getCron = (id) => db.prepare('SELECT * FROM crons WHERE id=?').get(id);

export function listCrons() {
  return db.prepare('SELECT * FROM crons ORDER BY id DESC').all();
}

export function createCron({
  name, schedule, projectId = null, groupId = null, prompt = null, enabled = 1,
  backfill = 0, retryOnFail = 0, startsAt = null, endsAt = null,
}) {
  if (!name) throw new Error('A name is required');
  if (!prompt || !String(prompt).trim()) throw new Error('A prompt is required');
  validateSchedule(schedule);
  validateWindow(startsAt, endsAt);
  const info = db.prepare(
    `INSERT INTO crons(name, schedule, project_id, group_id, prompt, enabled, backfill, retry_on_fail, starts_at, ends_at)
     VALUES(?,?,?,?,?,?,?,?,?,?)`,
  ).run(name, schedule, projectId, groupId, prompt, enabled ? 1 : 0, backfill ? 1 : 0, Number(retryOnFail) || 0, startsAt || null, endsAt || null);
  emit('crons');
  return getCron(info.lastInsertRowid);
}

export function updateCron(id, fields) {
  if ('schedule' in fields) validateSchedule(fields.schedule);
  if ('starts_at' in fields || 'ends_at' in fields) {
    const cur = getCron(id) || {};
    validateWindow('starts_at' in fields ? fields.starts_at : cur.starts_at, 'ends_at' in fields ? fields.ends_at : cur.ends_at);
  }
  const cols = ['name', 'schedule', 'project_id', 'group_id', 'prompt', 'enabled', 'backfill', 'retry_on_fail', 'starts_at', 'ends_at'];
  const sets = [], vals = [];
  for (const c of cols) if (c in fields) { sets.push(`${c}=?`); vals.push(fields[c] === '' ? null : fields[c]); }
  if (sets.length) { vals.push(id); db.prepare(`UPDATE crons SET ${sets.join(',')} WHERE id=?`).run(...vals); }
  emit('crons');
  return getCron(id);
}

export function deleteCron(id) { db.prepare('DELETE FROM crons WHERE id=?').run(id); emit('crons'); }

// Enqueue a cron's work once. Does NOT touch last_run.
export function runCronAction(cron) {
  log.info(`Cron fired: ${cron.name}`);
  const prompt = cron.prompt || 'Perform the scheduled task.';
  if (cron.group_id) return runGroup({ groupId: cron.group_id, prompt, scope: 'granted', cronId: cron.id }).tasks;
  return [createTask({ projectId: cron.project_id, title: `[cron] ${cron.name}`, prompt, cronId: cron.id })];
}

const markRun = (id) => { db.prepare("UPDATE crons SET last_run=datetime('now') WHERE id=?").run(id); emit('crons'); };

// Manual "run now": ignores the active window.
export function runCronNow(id) {
  const cron = getCron(id);
  if (!cron) throw new Error('Schedule not found');
  const tasks = runCronAction(cron);
  markRun(cron.id);
  return { cron: getCron(id), tasks };
}

/** Decide what each enabled cron owes at `now`. Pure apart from reading crons. */
export function dueCrons(crons, now, { newMinute = true, backfillMax = 14 } = {}) {
  const due = [];
  for (const cron of crons) {
    if (!cron.enabled || !withinWindow(cron, now)) continue;
    if (isInterval(cron.schedule)) {
      const plan = intervalPlan(cron, now, backfillMax);
      if (plan.runs > 0) due.push({ cron, runs: plan.runs, dropped: plan.dropped, kind: 'interval' });
    } else if (newMinute && cronMatches(cron.schedule, now)) {
      due.push({ cron, runs: 1, dropped: 0, kind: 'live' });
    } else if (cronCatchupDue(cron, now)) {
      due.push({ cron, runs: 1, dropped: 0, kind: 'catchup' });
    }
  }
  return due.sort((a, b) => scheduledMinuteOfDay(a.cron, now) - scheduledMinuteOfDay(b.cron, now));
}

export class Scheduler {
  constructor() { this.lastMinute = null; this.timer = null; }

  tick(now = new Date()) {
    const minuteKey = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}-${now.getHours()}-${now.getMinutes()}`;
    const newMinute = minuteKey !== this.lastMinute;
    if (newMinute) this.lastMinute = minuteKey;
    const crons = db.prepare('SELECT * FROM crons WHERE enabled=1').all();
    const due = dueCrons(crons, now, { newMinute, backfillMax: getSetting('cron_backfill_max') || 14 });
    for (const d of due) {
      try {
        for (let i = 0; i < d.runs; i++) runCronAction(d.cron);
        if (d.dropped) log.warn(`Cron ${d.cron.name}: backfilled ${d.runs} run(s), dropped ${d.dropped} older one(s)`);
        else if (d.kind === 'catchup') log.warn(`Cron ${d.cron.name}: caught up a missed scheduled run`);
      } catch (e) {
        log.error('cron fire', `${d.cron.name}: ${e.message}`);
      } finally {
        markRun(d.cron.id); // even on error, so a broken cron doesn't refire every tick
      }
    }
    return due;
  }

  start() {
    const loop = () => {
      try { this.tick(); } catch (e) { log.error('scheduler tick', e.message); }
      this.timer = setTimeout(loop, 15000);
    };
    loop();
    log.info('Scheduler started');
  }
  stop() { clearTimeout(this.timer); }
}

export const scheduler = new Scheduler();
