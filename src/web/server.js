import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bus } from '../events.js';
import { log } from '../logger.js';
import { PORT, HOST } from '../config.js';
import { getSetting, setSetting, allSettings } from '../db.js';
import * as registry from '../projects/registry.js';
import * as groups from '../projects/groups.js';
import * as tasksMod from '../tasks.js';
import * as alerts from '../alerts.js';
import * as cron from '../scheduler/cron.js';
import { engine as defaultEngine } from '../runner/engine.js';
import { sample, assess } from '../resource/governor.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Settings that must never be changed over HTTP (they name executables).
const LOCKED_SETTINGS = new Set(['claude_bin']);

// Accept camelCase or snake_case cron fields from clients.
function cronInput(body = {}) {
  const pick = (...keys) => keys.find((k) => k in body);
  const out = {};
  const map = {
    name: ['name'], schedule: ['schedule'], prompt: ['prompt'], enabled: ['enabled'], backfill: ['backfill'],
    project_id: ['projectId', 'project_id'], group_id: ['groupId', 'group_id'],
    retry_on_fail: ['retryOnFail', 'retry_on_fail'], starts_at: ['startsAt', 'starts_at'], ends_at: ['endsAt', 'ends_at'],
  };
  for (const [col, keys] of Object.entries(map)) {
    const k = pick(...keys);
    if (k !== undefined) out[col] = body[k];
  }
  for (const b of ['enabled', 'backfill']) if (b in out) out[b] = out[b] ? 1 : 0;
  for (const n of ['project_id', 'group_id', 'retry_on_fail']) if (n in out) out[n] = out[n] === '' || out[n] == null ? (n === 'retry_on_fail' ? 0 : null) : Number(out[n]);
  return out;
}

export function createApp({ engine = defaultEngine } = {}) {
  const app = express();
  app.use(express.json({ limit: '2mb' }));

  const distDir = path.join(__dirname, '..', '..', 'dist');
  if (fs.existsSync(path.join(distDir, 'index.html'))) {
    app.use(express.static(distDir, {
      setHeaders: (res, p) => { if (p.endsWith('index.html')) res.setHeader('Cache-Control', 'no-store'); },
    }));
  }

  const ok = (res, data) => res.json({ ok: true, data });
  const notFound = (res, what) => res.status(404).json({ ok: false, error: `${what} not found` });
  const wrap = (fn) => (req, res) => {
    try { fn(req, res); } catch (e) { res.status(400).json({ ok: false, error: e.message || String(e) }); }
  };
  const id = (req) => Number(req.params.id);

  // ---- live updates (SSE) ----
  app.get('/api/stream', (req, res) => {
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.flushHeaders();
    res.write(`data: ${JSON.stringify({ type: 'hello' })}\n\n`);
    const onEvent = (ev) => res.write(`data: ${JSON.stringify(ev)}\n\n`);
    bus.on('event', onEvent);
    const ping = setInterval(() => res.write(': ping\n\n'), 20000);
    req.on('close', () => { clearInterval(ping); bus.off('event', onEvent); });
  });

  // ---- status ----
  app.get('/api/health', (req, res) => ok(res, { status: 'ok' }));
  app.get('/api/status', wrap((req, res) => {
    ok(res, {
      resource: assess(sample()),
      running: engine.slots.map((r) => ({ ...tasksMod.getTask(r.taskId), suspended: r.suspended })),
      paused: !!getSetting('paused'),
      counts: tasksMod.countByStatus(),
      alerts: alerts.listAlerts(true),
    });
  }));
  app.post('/api/pause', wrap((req, res) => { setSetting('paused', !!req.body.paused); ok(res, { paused: !!req.body.paused }); }));

  // ---- settings ----
  app.get('/api/settings', wrap((req, res) => ok(res, allSettings())));
  app.post('/api/settings', wrap((req, res) => {
    for (const [k, v] of Object.entries(req.body || {})) {
      if (LOCKED_SETTINGS.has(k)) throw new Error(`Setting "${k}" can only be changed in the config file`);
      setSetting(k, v);
    }
    ok(res, allSettings());
  }));

  // ---- projects ----
  app.get('/api/projects', wrap((req, res) => ok(res, registry.listProjects())));
  app.post('/api/projects', wrap((req, res) => ok(res, registry.addProject(req.body.name, req.body.path))));
  app.post('/api/projects/rescan', wrap((req, res) => ok(res, { found: registry.syncDiscovered() })));
  app.post('/api/projects/run-across', wrap((req, res) => ok(res, groups.runAcrossProjects({
    prompt: req.body.prompt, scope: req.body.scope === 'all' ? 'all' : 'granted',
  }))));
  app.post('/api/projects/:id/grant', wrap((req, res) => {
    if (!registry.getProject(id(req))) return notFound(res, 'Project');
    ok(res, registry.setGrant(id(req), req.body.granted));
  }));
  app.post('/api/projects/:id', wrap((req, res) => {
    if (!registry.getProject(id(req))) return notFound(res, 'Project');
    ok(res, registry.updateProject(id(req), req.body));
  }));
  app.get('/api/projects/:id/policy', wrap((req, res) => {
    const p = registry.getProject(id(req));
    if (!p) return notFound(res, 'Project');
    ok(res, registry.toolPolicy(p));
  }));
  app.delete('/api/projects/:id', wrap((req, res) => { registry.deleteProject(id(req)); ok(res, {}); }));

  // ---- groups ----
  app.get('/api/groups', wrap((req, res) => ok(res, groups.listGroups().map(groups.groupWithMembers))));
  app.post('/api/groups', wrap((req, res) => ok(res, groups.createGroup(req.body))));
  app.post('/api/groups/:id/run', wrap((req, res) => ok(res, groups.runGroup({
    groupId: id(req), prompt: req.body.prompt, scope: req.body.scope === 'all' ? 'all' : 'granted',
  }))));
  app.post('/api/groups/:id', wrap((req, res) => {
    if (!groups.getGroup(id(req))) return notFound(res, 'Group');
    ok(res, groups.updateGroup(id(req), req.body));
  }));
  app.delete('/api/groups/:id', wrap((req, res) => { groups.deleteGroup(id(req)); ok(res, {}); }));

  // ---- tasks ----
  app.get('/api/tasks', wrap((req, res) => ok(res, tasksMod.listTasks({
    status: req.query.status, limit: Math.min(Number(req.query.limit) || 100, 1000),
  }))));
  app.post('/api/tasks', wrap((req, res) => {
    const { projectId = null, groupId = null, title, prompt, priority = 5 } = req.body;
    if (projectId && groupId) throw new Error('Give a projectId or a groupId, not both');
    if (projectId) registry.assertGranted(projectId);
    if (groupId) return ok(res, groups.runGroup({ groupId, prompt, scope: 'granted' }));
    ok(res, tasksMod.createTask({ projectId, title: title || 'Ad-hoc task', prompt, priority: Number(priority) }));
  }));
  app.get('/api/tasks/:id', wrap((req, res) => {
    const task = tasksMod.getTask(id(req));
    if (!task) return notFound(res, 'Task');
    ok(res, { task, events: tasksMod.taskEvents(id(req)), eventsTotal: tasksMod.taskEventCount(id(req)) });
  }));
  app.post('/api/tasks/:id/teach', wrap((req, res) => ok(res, engine.teachAndContinue(id(req), req.body.teaching, { approveTools: req.body.approveTools }))));
  app.post('/api/tasks/:id/cancel', wrap((req, res) => {
    if (engine.isRunning(id(req))) { engine.cancelRunning(id(req)); return ok(res, tasksMod.getTask(id(req))); }
    ok(res, tasksMod.cancelTask(id(req)));
  }));
  app.post('/api/tasks/:id/requeue', wrap((req, res) => {
    const t = tasksMod.getTask(id(req));
    if (!t) return notFound(res, 'Task');
    if (engine.isRunning(t.id) || t.status === 'running') throw new Error('Task is running');
    ok(res, tasksMod.setStatus(t.id, 'queued', { blocked_reason: null, error: null, finished_at: null }));
  }));
  app.post('/api/tasks/:id/edit', wrap((req, res) => ok(res, tasksMod.updateTaskFields(id(req), req.body))));
  app.post('/api/tasks/:id/pause', wrap((req, res) => {
    const t = tasksMod.getTask(id(req));
    if (engine.isRunning(id(req))) engine.pauseRunning(id(req));
    else if (t && t.status === 'queued') tasksMod.setStatus(t.id, 'paused');
    else throw new Error('Only running or queued tasks can be paused');
    ok(res, tasksMod.getTask(id(req)));
  }));
  app.post('/api/tasks/:id/resume', wrap((req, res) => {
    const t = tasksMod.getTask(id(req));
    if (engine.isRunning(id(req))) engine.resumeRunning(id(req));
    else if (t && t.status === 'paused') tasksMod.setStatus(t.id, 'queued');
    else throw new Error('Task is not paused');
    ok(res, tasksMod.getTask(id(req)));
  }));
  app.delete('/api/tasks/:id', wrap((req, res) => {
    if (engine.isRunning(id(req))) throw new Error('Task is running — cancel it first');
    tasksMod.deleteTask(id(req));
    ok(res, {});
  }));

  // ---- crons ----
  app.get('/api/crons', wrap((req, res) => ok(res, cron.listCrons().map((c) => ({ ...c, runs: tasksMod.runsForCron(c.id, 5) })))));
  app.post('/api/crons', wrap((req, res) => {
    const c = cronInput(req.body);
    ok(res, cron.createCron({
      name: c.name, schedule: c.schedule, prompt: c.prompt, projectId: c.project_id ?? null, groupId: c.group_id ?? null,
      enabled: c.enabled ?? 1, backfill: c.backfill ?? 0, retryOnFail: c.retry_on_fail ?? 0, startsAt: c.starts_at, endsAt: c.ends_at,
    }));
  }));
  app.post('/api/crons/:id/run', wrap((req, res) => ok(res, cron.runCronNow(id(req)))));
  app.post('/api/crons/:id', wrap((req, res) => ok(res, cron.updateCron(id(req), cronInput(req.body)))));
  app.delete('/api/crons/:id', wrap((req, res) => { cron.deleteCron(id(req)); ok(res, {}); }));

  // ---- alerts ----
  app.get('/api/alerts', wrap((req, res) => ok(res, alerts.listAlerts(!req.query.all))));
  app.post('/api/alerts/:id/clear', wrap((req, res) => { alerts.clearAlert(id(req)); ok(res, {}); }));
  app.post('/api/alerts/clear', wrap((req, res) => { alerts.clearAlerts(); ok(res, {}); }));

  app.use('/api', (req, res) => res.status(404).json({ ok: false, error: 'Not found' }));
  return app;
}

export function startServer({ port = PORT, host = HOST } = {}) {
  const server = createApp().listen(port, host, () => log.info(`Web UI on http://${host}:${port}`));
  return server;
}
