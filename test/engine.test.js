import './_setup.js';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { db, setSetting } from '../src/db.js';
import { Engine, buildPrompt, gitInstructions, scopeInstructions, approveRules, CRON_CLEANUP_RULE } from '../src/runner/engine.js';
import { createTask, getTask } from '../src/tasks.js';
import { createGroup } from '../src/projects/groups.js';
import { createCron } from '../src/scheduler/cron.js';
import { listAlerts } from '../src/alerts.js';

// A fake runner: records spawn args, lets the test decide the verdict.
function fakeRunner() {
  const calls = [];
  const spawnRunner = (opts) => {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    const h = {
      opts, signals: [], sid: 'sess-1234abcd',
      sessionId: () => h.sid,
      suspend: () => h.signals.push('STOP'),
      resume: () => h.signals.push('CONT'),
      kill: () => { h.signals.push('TERM'); resolve({ status: 'cancelled' }); },
      finish: (v) => resolve(v),
      promise,
    };
    calls.push(h);
    return h;
  };
  return { calls, spawnRunner };
}
const flush = () => new Promise((r) => setImmediate(r));

beforeEach(() => {
  for (const t of ['tasks', 'crons', 'groups', 'projects', 'alerts']) db.prepare(`DELETE FROM ${t}`).run();
  setSetting('paused', false);
  setSetting('emulator_reaper', 0); // never touch real processes from tests
});

const addProject = (granted = 1, extra = {}) => {
  const id = db.prepare('INSERT INTO projects(name,path,granted,git_commit,git_push) VALUES(?,?,?,?,?)')
    .run('p', `/tmp/p-${Math.random()}`, granted, extra.git_commit || 0, extra.git_push || 0).lastInsertRowid;
  return db.prepare('SELECT * FROM projects WHERE id=?').get(id);
};

test('scope instructions differ for guarded, broad and global tasks', () => {
  assert.match(scopeInstructions({ project: { id: 1 } }), /ONLY within the current project/);
  assert.match(scopeInstructions({ group: { path: '/work' } }), /GROUP of repositories under the parent directory: \/work/);
  assert.match(scopeInstructions({ workspace: '/ws' }), /global task\. Work inside \/ws/);
});

test('git instructions follow the per-project toggles', () => {
  assert.match(gitInstructions(null), /Do NOT commit or push/);
  assert.match(gitInstructions({ git_commit: 1 }), /MAY commit, but NEVER push/);
  assert.match(gitInstructions({ git_commit: 1, git_push: 1 }), /MAY commit and push/);
});

test('buildPrompt: cron cleanup rule only on cron tasks; resume, teaching, standing rules, summary', () => {
  const p = buildPrompt({ task: { prompt: 'Fix it', cron_id: null }, project: { git_commit: 0 } });
  assert.ok(!p.includes(CRON_CLEANUP_RULE));
  assert.match(p, /## Task\nFix it/);
  assert.match(p, /## Summary of work done/);
  const c = buildPrompt({ task: { prompt: 'x', cron_id: 3, resume_session: 's', teaching: 'use pnpm' }, standingRules: ['Be brief'] });
  assert.ok(c.includes(CRON_CLEANUP_RULE));
  assert.match(c, /## Resuming/);
  assert.match(c, /## Operator guidance for this task\nuse pnpm/);
  assert.match(c, /## Standing rules\n- Be brief/);
});

test('approveRules moves rules from deny to allow without duplicates', () => {
  const r = approveRules({ allowed: 'Read Bash(ls*)', disallowed: 'Bash(rm *) Bash(curl *)', approve: 'Bash(curl *) Read' });
  assert.equal(r.allowed, 'Read Bash(ls*) Bash(curl *)');
  assert.equal(r.disallowed, 'Bash(rm *)');
});

test('runs a granted project task in its directory and marks it done with a summary', async () => {
  const { calls, spawnRunner } = fakeRunner();
  const eng = new Engine({ spawnRunner });
  const p = addProject(1, { git_commit: 1 });
  const t = createTask({ projectId: p.id, title: 't', prompt: 'do' });
  const run = eng.tick();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opts.cwd, p.path);
  assert.match(calls[0].opts.allowed, /Bash\(git commit\*\)/);
  assert.match(calls[0].opts.disallowed, /Bash\(git push\*\)/);
  assert.equal(getTask(t.id).status, 'running');
  calls[0].finish({ status: 'done', result: 'work\n## Summary of work done\nNEEDS_OPERATOR: rotate the key\nDone.', cost: 0.5 });
  await run;
  const done = getTask(t.id);
  assert.equal(done.status, 'done');
  assert.match(done.summary, /^## Summary of work done/);
  assert.equal(done.cost_usd, 0.5);
  assert.ok(listAlerts().some((a) => /needs you: rotate the key/.test(a.message)), 'NEEDS_OPERATOR raises an alert');
});

test('ungranted project tasks never run; paused engine and busy machine start nothing', async () => {
  const { calls, spawnRunner } = fakeRunner();
  const eng = new Engine({ spawnRunner });
  const p = addProject(0);
  createTask({ projectId: p.id, title: 't', prompt: 'x' });
  eng.tick();
  assert.equal(calls.length, 0);

  createTask({ title: 'global', prompt: 'x' });
  setSetting('paused', true);
  eng.tick();
  assert.equal(calls.length, 0, 'paused');
  setSetting('paused', false);
  eng.verdict = { state: 'busy', reasons: [] };
  eng.tick();
  assert.equal(calls.length, 0, 'busy');
  eng.verdict = { state: 'idle', reasons: [] };
  const run = eng.tick();
  assert.equal(calls.length, 1, 'global task runs');
  assert.equal(calls[0].opts.cwd, process.env.CONDUCTOR_WORKSPACE);
  calls[0].finish({ status: 'done', result: 'ok' });
  await run;
});

test('broad group task runs at the group dir; git denied', async () => {
  const { calls, spawnRunner } = fakeRunner();
  const eng = new Engine({ spawnRunner });
  const g = createGroup({ name: 'g', path: '/tmp/grp', mode: 'broad', granted: 1 });
  createTask({ groupId: g.id, title: 'b', prompt: 'x', forced: 1 });
  const run = eng.tick();
  assert.equal(calls[0].opts.cwd, '/tmp/grp');
  assert.match(calls[0].opts.prompt, /GROUP of repositories/);
  assert.match(calls[0].opts.disallowed, /git commit/);
  calls[0].finish({ status: 'done', result: 'ok' });
  await run;
});

test('heavy load suspends, calm resumes, sustained load checkpoints and re-queues with the session', async () => {
  const { calls, spawnRunner } = fakeRunner();
  const eng = new Engine({ spawnRunner });
  setSetting('checkpoint_after_sec', 30);
  const t = createTask({ title: 'g', prompt: 'x' });
  const run = eng.tick();
  const h = calls[0];

  eng.onVerdict({ state: 'heavy', reasons: ['CPU 95%'], sample: { cpu: 95 } });
  assert.deepEqual(h.signals, ['STOP']);
  assert.equal(getTask(t.id).status, 'paused');
  eng.onVerdict({ state: 'idle', reasons: [], sample: { cpu: 10 } });
  assert.deepEqual(h.signals, ['STOP', 'CONT']);
  assert.equal(getTask(t.id).status, 'running');

  eng.onVerdict({ state: 'heavy', reasons: ['MEM 95%'], sample: { cpu: 50 } });
  eng.heavySince = Date.now() - 31_000;
  eng.onVerdict({ state: 'heavy', reasons: ['MEM 95%'], sample: { cpu: 50 } });
  await run;
  const after = getTask(t.id);
  assert.equal(after.status, 'queued', 'checkpointed back to the queue, not cancelled');
  assert.equal(after.resume_session, 'sess-1234abcd');
  assert.equal(eng.slots.length, 0);
  assert.equal(eng.tick(), null, 'nothing starts while still heavy');

  eng.onVerdict({ state: 'idle', reasons: [], sample: { cpu: 5 } });
  const resumed = eng.tick();
  assert.equal(calls[1].opts.resumeSessionId, 'sess-1234abcd');
  assert.match(calls[1].opts.prompt, /## Resuming/);
  calls[1].finish({ status: 'done', result: 'ok' });
  await resumed;
});

test('operator pause is not auto-resumed by the governor', async () => {
  const { spawnRunner } = fakeRunner();
  const eng = new Engine({ spawnRunner });
  const t = createTask({ title: 'g', prompt: 'x' });
  const run = eng.tick();
  assert.equal(eng.pauseRunning(t.id), true);
  eng.onVerdict({ state: 'idle', reasons: [], sample: { cpu: 1 } });
  assert.equal(getTask(t.id).status, 'paused');
  assert.equal(eng.resumeRunning(t.id), true);
  assert.equal(getTask(t.id).status, 'running');
  eng.cancelRunning(t.id);
  await run;
  assert.equal(getTask(t.id).status, 'cancelled');
});

test('blocked -> teach + approve tool -> re-queued resuming the session with updated policy', async () => {
  const { calls, spawnRunner } = fakeRunner();
  const eng = new Engine({ spawnRunner });
  const p = addProject(1);
  const t = createTask({ projectId: p.id, title: 't', prompt: 'x' });
  const run = eng.tick();
  calls[0].finish({ status: 'blocked', blockedReason: 'Permission to use Bash(curl x) denied', result: '' });
  await run;
  assert.equal(getTask(t.id).status, 'blocked');

  eng.teachAndContinue(t.id, 'it is fine', { approveTools: 'Bash(curl *)' });
  const re = getTask(t.id);
  assert.equal(re.status, 'queued');
  assert.equal(re.resume_session, 'sess-1234abcd');
  assert.match(re.teaching, /APPROVED these tool\(s\): Bash\(curl \*\)/);
  const proj = db.prepare('SELECT * FROM projects WHERE id=?').get(p.id);
  assert.match(proj.allowed_tools, /Bash\(curl \*\)/);
  assert.doesNotMatch(proj.disallowed_tools, /curl/);
  assert.throws(() => eng.teachAndContinue(t.id, 'again'), /not blocked/);
});

test('transient errors retry with backoff; limit fails; cron retry_on_fail re-queues', async () => {
  const { calls, spawnRunner } = fakeRunner();
  const eng = new Engine({ spawnRunner });
  setSetting('retry_backoff_sec', 1000);

  const t1 = createTask({ title: 'net', prompt: 'x' });
  let run = eng.tick();
  calls[0].finish({ status: 'transient', result: '' });
  await run;
  assert.equal(getTask(t1.id).status, 'paused');
  assert.equal(getTask(t1.id).retries, 1);
  db.prepare("UPDATE tasks SET status='done' WHERE id=?").run(t1.id);

  const t2 = createTask({ title: 'lim', prompt: 'x' });
  run = eng.tick();
  calls[1].finish({ status: 'limit', result: 'usage limit reached' });
  await run;
  assert.equal(getTask(t2.id).status, 'failed');

  const c = createCron({ name: 'c', schedule: '@daily', prompt: 'x', retryOnFail: 1 });
  const t3 = createTask({ title: 'cron', prompt: 'x', cronId: c.id });
  run = eng.tick();
  calls[2].finish({ status: 'failed', result: 'boom' });
  await run;
  assert.equal(getTask(t3.id).status, 'paused', 'first failure auto-restarts');
  db.prepare("UPDATE tasks SET status='queued' WHERE id=?").run(t3.id);
  run = eng.tick();
  calls[3].finish({ status: 'failed', result: 'boom' });
  await run;
  assert.equal(getTask(t3.id).status, 'failed', 'gives up after retry_on_fail');
});

test('a failed exit that still produced the summary heading counts as done; empty done fails', async () => {
  const { calls, spawnRunner } = fakeRunner();
  const eng = new Engine({ spawnRunner });
  const a = createTask({ title: 'a', prompt: 'x' });
  let run = eng.tick();
  calls[0].finish({ status: 'failed', result: '## Summary of work done\nShipped it.' });
  await run;
  assert.equal(getTask(a.id).status, 'done');

  const b = createTask({ title: 'b', prompt: 'x' });
  run = eng.tick();
  calls[1].finish({ status: 'done', result: '' });
  await run;
  assert.equal(getTask(b.id).status, 'failed');
});

test('spawn failure marks the task failed instead of crashing the loop', async () => {
  const eng = new Engine({ spawnRunner: () => { throw new Error('ENOENT claude'); } });
  const t = createTask({ title: 'x', prompt: 'x' });
  await eng.tick();
  assert.equal(getTask(t.id).status, 'failed');
  assert.match(getTask(t.id).error, /ENOENT/);
  await flush();
});
