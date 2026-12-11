import { db } from './db.js';
import { emit } from './events.js';

export function createTask({
  projectId = null, groupId = null, cronId = null,
  title, prompt, priority = 5, resumeSession = null, forced = 0,
}) {
  if (!prompt || !String(prompt).trim()) throw new Error('A prompt is required');
  const info = db.prepare(
    `INSERT INTO tasks(project_id, group_id, cron_id, title, prompt, priority, resume_session, forced)
     VALUES(?,?,?,?,?,?,?,?)`,
  ).run(projectId, groupId, cronId, title || 'Task', prompt, priority, resumeSession, forced ? 1 : 0);
  emit('tasks');
  return getTask(info.lastInsertRowid);
}

export function getTask(id) {
  return db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
}

/** @param {{ status?: string, limit?: number }} [opts] */
export function listTasks({ status, limit = 100 } = {}) {
  if (status) {
    return db.prepare('SELECT * FROM tasks WHERE status = ? ORDER BY id DESC LIMIT ?').all(status, limit);
  }
  return db.prepare('SELECT * FROM tasks ORDER BY id DESC LIMIT ?').all(limit);
}

/**
 * Pick the next task to run. Interrupted work (it has a session to resume) goes
 * before new work, then priority (lower first), then age.
 * Eligible: no project (group/global task), a granted project, or a forced task.
 * busyProjectIds: projects already running a task — never run two in one repo.
 */
export function nextQueued(grantedProjectIds, busyProjectIds = new Set()) {
  const rows = db.prepare(
    `SELECT * FROM tasks WHERE status='queued'
      ORDER BY (resume_session IS NOT NULL) DESC, priority ASC, id ASC`,
  ).all();
  return rows.find((t) => (t.project_id == null || !busyProjectIds.has(t.project_id))
    && (t.project_id == null || t.forced || grantedProjectIds.has(t.project_id))) || null;
}

const STATUS_COLUMNS = new Set([
  'session_id', 'resume_session', 'result', 'summary', 'error', 'blocked_reason',
  'teaching', 'retries', 'cost_usd', 'started_at', 'finished_at',
]);

export function setStatus(id, status, extra = {}) {
  for (const k of Object.keys(extra)) if (!STATUS_COLUMNS.has(k)) throw new Error(`Unknown task field: ${k}`);
  const fields = { status, ...extra };
  const sets = Object.keys(fields).map((c) => `${c} = @${c}`).join(', ');
  db.prepare(`UPDATE tasks SET ${sets} WHERE id = @id`).run({ id, ...fields });
  emit('tasks', { taskId: id, status });
  return getTask(id);
}

export function appendEvent(taskId, kind, text) {
  db.prepare('INSERT INTO task_events(task_id, kind, text) VALUES(?,?,?)').run(taskId, kind, text ?? '');
  emit('task_event', { taskId, kind, text });
}

// The MOST RECENT `limit` events in chronological order (keep the tail: the
// conclusion of a long run matters more than its verbose middle).
export function taskEvents(taskId, limit = 500) {
  return db.prepare(
    'SELECT * FROM (SELECT * FROM task_events WHERE task_id = ? ORDER BY id DESC LIMIT ?) ORDER BY id ASC',
  ).all(taskId, limit);
}

export function taskEventCount(taskId) {
  return db.prepare('SELECT count(*) AS c FROM task_events WHERE task_id = ?').get(taskId).c;
}

export function cancelTask(id) {
  const t = getTask(id);
  if (t && ['queued', 'paused', 'blocked'].includes(t.status)) {
    setStatus(id, 'cancelled', { finished_at: new Date().toISOString() });
  }
  return getTask(id);
}

export function updateTaskFields(id, { title, prompt, priority }) {
  const sets = [], vals = [];
  if (title != null) { sets.push('title = ?'); vals.push(title); }
  if (prompt != null) { sets.push('prompt = ?'); vals.push(prompt); }
  if (priority != null) { sets.push('priority = ?'); vals.push(+priority); }
  if (sets.length) { vals.push(id); db.prepare(`UPDATE tasks SET ${sets.join(', ')} WHERE id = ?`).run(...vals); }
  emit('tasks');
  return getTask(id);
}

export function deleteTask(id) {
  db.prepare('DELETE FROM tasks WHERE id = ?').run(id);
  emit('tasks');
}

// Last N runs produced by a given cron (most recent first).
export function runsForCron(cronId, limit = 5) {
  return db.prepare(
    'SELECT id, title, status, cost_usd, created_at, started_at, finished_at FROM tasks WHERE cron_id = ? ORDER BY id DESC LIMIT ?',
  ).all(cronId, limit);
}

export function countByStatus() {
  const out = { queued: 0, running: 0, paused: 0, blocked: 0, done: 0, failed: 0, cancelled: 0 };
  for (const r of db.prepare('SELECT status, COUNT(*) n FROM tasks GROUP BY status').all()) out[r.status] = r.n;
  return out;
}
