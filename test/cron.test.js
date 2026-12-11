import './_setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../src/db.js';
import {
  cronMatches, isInterval, periodMs, intervalDue, intervalPlan, cronCatchupDue, scheduledMinuteOfDay,
  validCronExpr, withinWindow, dueCrons, createCron, updateCron, runCronNow, Scheduler,
} from '../src/scheduler/cron.js';
import { createGroup } from '../src/projects/groups.js';

test('cronMatches: 5-field expressions', () => {
  const d = new Date('2026-10-03T02:00:00'); // Sat, day 3, month 10, 02:00
  assert.equal(cronMatches('0 2 * * *', d), true, 'daily at 02:00 matches');
  assert.equal(cronMatches('0 3 * * *', d), false, 'wrong hour');
  assert.equal(cronMatches('*/30 * * * *', d), true, 'step match at minute 0');
  assert.equal(cronMatches('0 2 3 10 *', d), true, 'day+month match');
  assert.equal(cronMatches('0 2 * * 1', d), false, 'wrong weekday (Mon)');
  assert.equal(cronMatches('0 1-3 * * 6', d), true, 'range + Saturday');
  assert.equal(cronMatches('0 0,2,4 * * *', d), true, 'list');
  assert.equal(cronMatches('bad expr', d), false, 'malformed -> false');
});

test('validCronExpr: rejects malformed or out-of-range fields', () => {
  for (const ok of ['0 2 * * *', '*/15 * * * *', '0 9-17/2 * * 1-5', '5,35 * 1,15 * *']) assert.equal(validCronExpr(ok), true, ok);
  for (const bad of ['', '* * * *', '60 * * * *', '0 24 * * *', '0 0 0 * *', '0 0 * 13 *', '0 0 * * 7', '*/0 * * * *', '5-1 * * * *', 'a b c d e']) {
    assert.equal(validCronExpr(bad), false, bad);
  }
});

test('interval schedules', () => {
  assert.equal(isInterval('@daily'), true);
  assert.equal(isInterval('every:900'), true);
  assert.equal(isInterval('0 2 * * *'), false);
  assert.equal(periodMs('@hourly'), 3600e3);
  assert.equal(periodMs('every:120'), 120000);
});

test('intervalPlan: coalesce vs backfill after downtime', () => {
  const now = new Date('2026-10-05T00:00:00Z');
  const daily = (last, backfill) => ({ schedule: '@daily', last_run: last, backfill });
  assert.deepEqual(intervalPlan(daily(null, 0), now), { runs: 1, dropped: 0 }, 'never-run -> single kickoff');
  assert.deepEqual(intervalPlan(daily('2026-10-04 12:00:00', 0), now), { runs: 0, dropped: 0 }, 'not yet due');
  assert.deepEqual(intervalPlan(daily('2026-10-02 00:00:00', 0), now), { runs: 1, dropped: 0 }, 'backfill off -> 1 catch-up');
  assert.deepEqual(intervalPlan(daily('2026-10-02 00:00:00', 1), now, 14), { runs: 3, dropped: 0 }, 'backfill on -> N runs');
  assert.deepEqual(intervalPlan(daily('2026-09-15 00:00:00', 1), now, 14), { runs: 14, dropped: 6 }, 'capped, rest dropped');
});

test('cronCatchupDue: fixed-time crons recover missed runs when backfill is on', () => {
  const now = new Date('2026-10-14T11:53:00');
  const job = (last, backfill, schedule = '0 7 * * *') => ({ schedule, last_run: last, backfill });
  assert.equal(cronCatchupDue(job('2026-10-13 03:13:22', 1), now), true, 'missed 07:00 today -> catch up');
  assert.equal(cronCatchupDue(job('2026-10-13 03:13:22', 0), now), false, 'backfill off -> no catch-up');
  assert.equal(cronCatchupDue(job('2026-10-14 07:00:05', 1), now), false, 'already ran today -> not due');
  assert.equal(cronCatchupDue(job('2026-10-10 00:00:00', 1, '@daily'), now), false, 'interval -> not handled here');
  assert.equal(cronCatchupDue(job('2026-10-10 00:00:00', 1, 'bad'), now), false, 'malformed -> false');
});

test('scheduledMinuteOfDay: orders due jobs by scheduled time of day', () => {
  const now = new Date('2026-10-14T11:53:00');
  assert.equal(scheduledMinuteOfDay({ schedule: '0 7 * * *' }, now), 420);
  assert.equal(scheduledMinuteOfDay({ schedule: '30 11 * * *' }, now), 690);
  assert.ok(scheduledMinuteOfDay({ schedule: '@daily' }, now) > 690, 'interval sorts last');
  assert.equal(scheduledMinuteOfDay({ schedule: '*/30 * * * *' }, now), 11 * 60 + 53, 'wildcard hour -> now');
});

test('intervalDue: fires when a period has elapsed', () => {
  const now = new Date('2026-10-03T12:00:00Z');
  assert.equal(intervalDue({ schedule: 'every:60', last_run: '2026-10-03 11:58:00' }, now), true);
  assert.equal(intervalDue({ schedule: 'every:600', last_run: '2026-10-03 11:58:00' }, now), false);
  assert.equal(intervalDue({ schedule: '@hourly', last_run: null }, now), true, 'never run -> due');
});

test('withinWindow: start/until bounds, date-only end is inclusive', () => {
  const c = { starts_at: '2026-10-10', ends_at: '2026-10-12' };
  assert.equal(withinWindow(c, new Date('2026-10-09T23:59:00')), false);
  assert.equal(withinWindow(c, new Date('2026-10-10T00:00:00')), true);
  assert.equal(withinWindow(c, new Date('2026-10-12T23:59:00')), true);
  assert.equal(withinWindow(c, new Date('2026-10-13T00:00:01')), false);
  assert.equal(withinWindow({}, new Date()), true, 'no bounds -> always');
});

test('dueCrons: live, catch-up, interval, window and ordering', () => {
  const now = new Date('2026-10-14T09:00:00');
  const crons = [
    { id: 1, enabled: 1, schedule: '0 9 * * *', last_run: '2026-10-13 09:00:00' },
    { id: 2, enabled: 1, schedule: '0 7 * * *', backfill: 1, last_run: '2026-10-13 07:00:00' },
    { id: 3, enabled: 1, schedule: '@hourly', last_run: null },
    { id: 4, enabled: 1, schedule: '0 9 * * *', ends_at: '2026-10-01' },
    { id: 5, enabled: 0, schedule: '0 9 * * *' },
  ];
  const due = dueCrons(crons, now);
  assert.deepEqual(due.map((d) => [d.cron.id, d.kind]), [[2, 'catchup'], [1, 'live'], [3, 'interval']]);
  assert.deepEqual(dueCrons(crons, now, { newMinute: false }).map((d) => d.cron.id), [2, 3], 'no double fire in same minute');
});

test('createCron validates schedule, prompt and window', () => {
  assert.throws(() => createCron({ name: 'x', schedule: '99 * * * *', prompt: 'p' }), /Invalid schedule/);
  assert.throws(() => createCron({ name: 'x', schedule: '@daily', prompt: '' }), /prompt/);
  assert.throws(() => createCron({ name: 'x', schedule: '@daily', prompt: 'p', startsAt: '2026-12-01', endsAt: '2026-11-01' }), /after end/);
  const c = createCron({ name: 'ok', schedule: 'every:300', prompt: 'p', retryOnFail: 2 });
  assert.equal(c.retry_on_fail, 2);
  assert.throws(() => updateCron(c.id, { schedule: 'nope' }), /Invalid schedule/);
  assert.equal(updateCron(c.id, { enabled: 0 }).enabled, 0);
});

test('Scheduler.tick enqueues tasks and stamps last_run; run-now ignores the window', () => {
  db.prepare('DELETE FROM crons').run();
  db.prepare('DELETE FROM tasks').run();
  const c = createCron({ name: 'nightly', schedule: '@hourly', prompt: 'do it' });
  const s = new Scheduler();
  s.tick(new Date());
  const tasks = db.prepare('SELECT * FROM tasks WHERE cron_id = ?').all(c.id);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].title, '[cron] nightly');
  assert.ok(db.prepare('SELECT last_run FROM crons WHERE id=?').get(c.id).last_run);
  s.tick(new Date());
  assert.equal(db.prepare('SELECT COUNT(*) n FROM tasks WHERE cron_id = ?').get(c.id).n, 1, 'not due again yet');

  const closed = createCron({ name: 'closed', schedule: '@hourly', prompt: 'x', endsAt: '2000-01-01' });
  s.tick(new Date());
  assert.equal(db.prepare('SELECT COUNT(*) n FROM tasks WHERE cron_id = ?').get(closed.id).n, 0, 'outside window');
  assert.equal(runCronNow(closed.id).tasks.length, 1, 'manual run ignores the window');
});

test('a failing group cron is still stamped, so it does not refire every tick', () => {
  db.prepare('DELETE FROM crons').run();
  const g = createGroup({ name: 'empty', path: '/nonexistent/empty-group' });
  const c = createCron({ name: 'grp', schedule: '@hourly', prompt: 'x', groupId: g.id });
  new Scheduler().tick(new Date());
  assert.ok(db.prepare('SELECT last_run FROM crons WHERE id=?').get(c.id).last_run);
});
