import './_setup.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../src/web/server.js';
import { Engine } from '../src/runner/engine.js';
import { db, setSetting } from '../src/db.js';
import { HOME } from './_setup.js';

let server, base;
const engine = new Engine({ spawnRunner: () => { throw new Error('not in tests'); } });

before(async () => {
  setSetting('emulator_reaper', 0);
  server = createApp({ engine }).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}/api`;
});
after(() => server.close());

async function call(method, p, body) {
  const r = await fetch(base + p, {
    method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, ...(await r.json()) };
}

test('health and status', async () => {
  assert.equal((await call('GET', '/health')).data.status, 'ok');
  const s = await call('GET', '/status');
  assert.equal(s.ok, true);
  assert.ok(['idle', 'busy', 'heavy', 'danger'].includes(s.data.resource.state));
  assert.equal(typeof s.data.counts.queued, 'number');
});

test('projects: add, grant guard on task creation, git toggles, policy', async () => {
  const dir = fs.mkdtempSync(path.join(HOME, 'api-proj-'));
  const p = (await call('POST', '/projects', { path: dir })).data;
  assert.equal(p.granted, 0);
  const denied = await call('POST', '/tasks', { projectId: p.id, prompt: 'x' });
  assert.equal(denied.status, 400);
  assert.match(denied.error, /not granted/);
  await call('POST', `/projects/${p.id}/grant`, { granted: true });
  await call('POST', `/projects/${p.id}`, { git_commit: true });
  const pol = (await call('GET', `/projects/${p.id}/policy`)).data;
  assert.match(pol.allowed, /git commit/);
  const t = await call('POST', '/tasks', { projectId: p.id, prompt: 'do', title: 'T' });
  assert.equal(t.data.status, 'queued');
  const detail = await call('GET', `/tasks/${t.data.id}`);
  assert.equal(detail.data.task.title, 'T');
  assert.equal((await call('GET', '/tasks/999999')).status, 404);
  assert.equal((await call('POST', '/projects/999999/grant', { granted: true })).status, 404);
});

test('tasks: pause, resume, cancel, requeue, delete', async () => {
  const t = (await call('POST', '/tasks', { prompt: 'global work' })).data;
  assert.equal((await call('POST', `/tasks/${t.id}/pause`)).data.status, 'paused');
  assert.equal((await call('POST', `/tasks/${t.id}/resume`)).data.status, 'queued');
  assert.equal((await call('POST', `/tasks/${t.id}/cancel`)).data.status, 'cancelled');
  assert.equal((await call('POST', `/tasks/${t.id}/requeue`)).data.status, 'queued');
  assert.equal((await call('POST', `/tasks/${t.id}/teach`, { teaching: 'x' })).status, 400, 'only blocked tasks can be taught');
  assert.equal((await call('DELETE', `/tasks/${t.id}`)).ok, true);
  assert.equal((await call('POST', '/tasks', { prompt: '' })).status, 400);
});

test('crons: create (camelCase or snake_case), validate, run now, list with runs', async () => {
  const bad = await call('POST', '/crons', { name: 'bad', schedule: '61 * * * *', prompt: 'x' });
  assert.equal(bad.status, 400);
  const c = (await call('POST', '/crons', { name: 'n', schedule: '0 3 * * *', prompt: 'nightly', backfill: true, starts_at: '2026-01-01' })).data;
  assert.equal(c.backfill, 1);
  assert.equal(c.starts_at, '2026-01-01');
  const u = (await call('POST', `/crons/${c.id}`, { enabled: false, retryOnFail: 2 })).data;
  assert.equal(u.enabled, 0);
  assert.equal(u.retry_on_fail, 2);
  const run = (await call('POST', `/crons/${c.id}/run`)).data;
  assert.equal(run.tasks.length, 1);
  const list = (await call('GET', '/crons')).data;
  assert.equal(list.find((x) => x.id === c.id).runs.length, 1);
  assert.equal((await call('DELETE', `/crons/${c.id}`)).ok, true);
});

test('groups: create, run broad requires grant', async () => {
  const g = (await call('POST', '/groups', { name: 'g', path: path.join(HOME, 'grp'), mode: 'broad' })).data;
  assert.equal((await call('POST', `/groups/${g.id}/run`, { prompt: 'x' })).status, 400);
  await call('POST', `/groups/${g.id}`, { granted: true });
  const r = (await call('POST', `/groups/${g.id}/run`, { prompt: 'x' })).data;
  assert.equal(r.mode, 'broad');
  assert.equal((await call('GET', '/groups')).data.length >= 1, true);
});

test('settings: update, locked keys refused; pause toggle; alerts; unknown route 404', async () => {
  const s = (await call('POST', '/settings', { cpu_throttle: 70 })).data;
  assert.equal(s.cpu_throttle, 70);
  assert.equal((await call('POST', '/settings', { claude_bin: '/bin/sh' })).status, 400);
  assert.equal((await call('POST', '/pause', { paused: true })).data.paused, true);
  await call('POST', '/pause', { paused: false });
  db.prepare("INSERT INTO alerts(level,message) VALUES('warn','hello')").run();
  const al = (await call('GET', '/alerts')).data;
  assert.ok(al.some((a) => a.message === 'hello'));
  await call('POST', '/alerts/clear');
  assert.equal((await call('GET', '/alerts')).data.length, 0);
  assert.equal((await call('GET', '/nope')).status, 404);
});
