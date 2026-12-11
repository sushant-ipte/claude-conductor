import Database from 'better-sqlite3';
import { DB_PATH, ensureDirs, DEFAULTS } from './config.js';

ensureDirs();

export const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS projects (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL,
  path        TEXT NOT NULL UNIQUE,
  granted     INTEGER NOT NULL DEFAULT 0,  -- only granted projects may be acted on
  allowed_tools    TEXT,                    -- NULL = default_allowed_tools setting
  disallowed_tools TEXT,                    -- NULL = default_disallowed_tools setting
  git_commit  INTEGER NOT NULL DEFAULT 0,  -- allow git commit in this project
  git_push    INTEGER NOT NULL DEFAULT 0,  -- allow git push in this project
  notes       TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

-- A group clubs the repos under a parent directory. mode 'fanout' = one guarded
-- task per member repo; mode 'broad' = one task at the parent dir with access to
-- every repo underneath (requires the group itself to be granted).
CREATE TABLE IF NOT EXISTS groups (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL,
  path        TEXT NOT NULL UNIQUE,
  mode        TEXT NOT NULL DEFAULT 'fanout',
  granted     INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS crons (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL,
  schedule    TEXT NOT NULL,   -- 5-field cron, @hourly/@daily/@weekly/@monthly, or every:<seconds>
  project_id  INTEGER REFERENCES projects(id) ON DELETE SET NULL,
  group_id    INTEGER REFERENCES groups(id) ON DELETE SET NULL,
  prompt      TEXT,
  enabled     INTEGER NOT NULL DEFAULT 1,
  backfill    INTEGER NOT NULL DEFAULT 0, -- replay missed runs after downtime (capped)
  retry_on_fail INTEGER NOT NULL DEFAULT 0, -- re-queue a failed run up to N times
  starts_at   TEXT,            -- optional active window (YYYY-MM-DD or local datetime)
  ends_at     TEXT,
  last_run    TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS tasks (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id  INTEGER REFERENCES projects(id) ON DELETE SET NULL,
  group_id    INTEGER REFERENCES groups(id) ON DELETE SET NULL,
  cron_id     INTEGER REFERENCES crons(id) ON DELETE SET NULL,
  title       TEXT NOT NULL,
  prompt      TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'queued',  -- queued running paused blocked done failed cancelled
  priority    INTEGER NOT NULL DEFAULT 5,      -- lower runs first
  forced      INTEGER NOT NULL DEFAULT 0,      -- explicitly bypass the grant guard
  session_id  TEXT,
  resume_session TEXT,
  result      TEXT,
  summary     TEXT,
  error       TEXT,
  blocked_reason TEXT,
  teaching    TEXT,
  retries     INTEGER NOT NULL DEFAULT 0,
  cost_usd    REAL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  started_at  TEXT,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);

CREATE TABLE IF NOT EXISTS task_events (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id  INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  ts       TEXT NOT NULL DEFAULT (datetime('now')),
  kind     TEXT NOT NULL,     -- system|assistant|tool_use|tool_result|result|stderr
  text     TEXT
);
CREATE INDEX IF NOT EXISTS idx_events_task ON task_events(task_id);

CREATE TABLE IF NOT EXISTS alerts (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  level       TEXT NOT NULL,   -- info|warn|critical
  message     TEXT NOT NULL,
  active      INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT
);
`);

// ---- settings helpers -------------------------------------------------------
const getSettingStmt = db.prepare('SELECT value FROM settings WHERE key = ?');
const setSettingStmt = db.prepare(
  'INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
);

export function getSetting(key, fallback = undefined) {
  const row = getSettingStmt.get(key);
  if (!row) return fallback;
  try {
    return JSON.parse(row.value);
  } catch {
    return row.value;
  }
}
export function setSetting(key, value) {
  setSettingStmt.run(key, JSON.stringify(value));
}
export function allSettings() {
  const out = {};
  for (const r of db.prepare('SELECT key, value FROM settings').all()) {
    try { out[r.key] = JSON.parse(r.value); } catch { out[r.key] = r.value; }
  }
  return out;
}

// Seed defaults once (existing values are never overwritten).
for (const [k, v] of Object.entries(DEFAULTS)) {
  if (getSetting(k) === undefined) setSetting(k, v);
}

// ---- retention --------------------------------------------------------------
// Drop FINISHED rows past the retention window. Active work (queued/running/
// paused/blocked) is never touched. task_events cascade with their task.
export function pruneOldData() {
  const days = Number(getSetting('retention_days')) || 14;
  const cutoff = `-${days} days`;
  const run = db.transaction(() => {
    const tasks = db.prepare(
      `DELETE FROM tasks
         WHERE status IN ('done','failed','cancelled')
           AND COALESCE(finished_at, created_at) < datetime('now', ?)`,
    ).run(cutoff).changes;
    const alerts = db.prepare(
      `DELETE FROM alerts WHERE active = 0 AND created_at < datetime('now', ?)`,
    ).run(cutoff).changes;
    return { tasks, alerts };
  });
  return run();
}
