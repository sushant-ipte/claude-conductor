import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

// ---------------------------------------------------------------------------
// Configuration. Everything has a sane default; override with environment
// variables or a JSON config file (CONDUCTOR_CONFIG, default
// $CONDUCTOR_HOME/config.json). Precedence: env > config file > defaults.
// ---------------------------------------------------------------------------

const expandHome = (p) => (typeof p === 'string' && p.startsWith('~')
  ? path.join(os.homedir(), p.slice(1))
  : p);

// Where conductor keeps its SQLite database and logs.
export const DATA_DIR = path.resolve(expandHome(
  process.env.CONDUCTOR_HOME || path.join(os.homedir(), '.claude-conductor'),
));

export const CONFIG_PATH = path.resolve(expandHome(
  process.env.CONDUCTOR_CONFIG || path.join(DATA_DIR, 'config.json'),
));

/** Read the optional JSON config file. Missing file -> {}; malformed -> throws. */
export function loadConfigFile(file = CONFIG_PATH) {
  if (!fs.existsSync(file)) return {};
  const raw = fs.readFileSync(file, 'utf8');
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('top level must be an object');
    return parsed;
  } catch (e) {
    throw new Error(`Invalid config file ${file}: ${e.message}`);
  }
}

const fileConfig = loadConfigFile();

export const DB_PATH = path.join(DATA_DIR, 'conductor.db');
export const LOG_DIR = path.join(DATA_DIR, 'logs');

export const HOST = process.env.CONDUCTOR_HOST || fileConfig.host || '127.0.0.1';
export const PORT = Number(process.env.CONDUCTOR_PORT || fileConfig.port || 7878);

/** Split a PATH-style list (':' separated) or accept an array. */
export function parseRoots(value) {
  if (!value) return [];
  const list = Array.isArray(value) ? value : String(value).split(path.delimiter);
  return list.filter(Boolean).map((p) => path.resolve(expandHome(p)));
}

// Directories scanned for projects. Discovered projects start LOCKED (ungranted).
// Empty by default: nothing is scanned until you configure a root.
export const PROJECT_ROOTS = parseRoots(process.env.CONDUCTOR_ROOTS || fileConfig.projectRoots);

// Working directory for GLOBAL-scope tasks (no project, no group).
export const GLOBAL_WORKSPACE = path.resolve(expandHome(
  process.env.CONDUCTOR_WORKSPACE || fileConfig.globalWorkspace || path.join(DATA_DIR, 'workspace'),
));

// Bootstrap defaults for runtime settings. They are seeded into the settings
// table once and can then be changed from the web UI / API. Values under
// "settings" in the config file override these defaults at seed time.
export const BASE_DEFAULTS = {
  // --- resource governor (percent, or load-per-core for load_throttle) ---
  cpu_throttle: 75, // above this rolling CPU %, start no NEW tasks
  cpu_suspend: 88, // above this, SIGSTOP running tasks
  cpu_resume: 60, // below this, SIGCONT paused tasks
  mem_throttle: 85,
  mem_suspend: 92,
  swap_throttle: 25,
  swap_suspend: 50,
  load_throttle: 0.9,
  checkpoint_after_sec: 30, // heavy load this long -> save session, kill, re-queue
  self_kill_sustained_sec: 120, // sustained danger -> exit (a supervisor restarts us)
  self_kill_cpu: 95,
  self_kill_mem: 95,
  self_kill_swap: 85,
  sample_interval_ms: 3000,
  // --- extra parallel slots (only when the queue is long and RAM is free) ---
  parallel_min_queue: 5,
  parallel_min_free_mem: 45,
  // --- orphan Android emulator reaper ---
  emulator_reaper: 1, // 0 disables the reaper and emulator CPU pinning entirely
  emulator_max_cores: 4, // pin headless emulators to this many CPUs (0 = no cap)
  emulator_idle_grace_sec: 600, // headless emulator alive this long with no task -> stopped
  // --- Linux: hold a systemd-inhibit sleep lock while a task runs ---
  inhibit_sleep: 0,
  // --- housekeeping ---
  retention_days: 14,
  cron_backfill_max: 14,
  max_retries: 3,
  retry_backoff_sec: 30,
  // --- Claude Code ---
  claude_bin: process.env.CLAUDE_BIN || 'claude',
  claude_model: '', // blank = Claude Code's default model
  // Guarded tool policy (Claude Code permission rule syntax).
  default_allowed_tools: [
    'Read', 'Edit', 'Write', 'Glob', 'Grep', 'TodoWrite', 'WebFetch', 'WebSearch',
    'Bash(npm run *)', 'Bash(npm test*)', 'Bash(npm ci)', 'Bash(npm install)',
    'Bash(node *)', 'Bash(ls*)', 'Bash(cat *)', 'Bash(grep *)', 'Bash(find *)',
    'Bash(git status*)', 'Bash(git diff*)', 'Bash(git log*)', 'Bash(git add*)',
    'Bash(git branch*)', 'Bash(git checkout*)',
  ].join(' '),
  default_disallowed_tools: [
    'Bash(rm *)', 'Bash(sudo *)', 'Bash(docker *)', 'Bash(kill *)',
    'Bash(npm publish*)', 'Bash(curl *)', 'Bash(wget *)', 'Bash(* deploy*)',
    'Bash(shutdown*)', 'Bash(reboot*)',
  ].join(' '),
  // Extra standing rules appended to every task prompt (one per line). Empty by default.
  standing_rules: [],
  // Claude Code plugins to switch OFF for conductor runs only (e.g. ["name@marketplace"]).
  task_disabled_plugins: [],
};

export const DEFAULTS = {
  ...BASE_DEFAULTS,
  ...(fileConfig.settings && typeof fileConfig.settings === 'object' ? fileConfig.settings : {}),
};

export function ensureDirs() {
  for (const d of [DATA_DIR, LOG_DIR, GLOBAL_WORKSPACE]) fs.mkdirSync(d, { recursive: true });
}
