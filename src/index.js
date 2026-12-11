#!/usr/bin/env node
import { ensureDirs, DATA_DIR, PROJECT_ROOTS } from './config.js';
import { log } from './logger.js';
import { db, pruneOldData } from './db.js';
import { Governor } from './resource/governor.js';
import { engine } from './runner/engine.js';
import { scheduler } from './scheduler/cron.js';
import { syncDiscovered } from './projects/registry.js';
import { startServer } from './web/server.js';

ensureDirs();
log.info(`claude-conductor starting (data: ${DATA_DIR})`);

// Recover work left 'running'/'paused' by a crash or reboot: back to the queue,
// carrying the session forward so it RESUMES instead of starting over.
const recovered = db.prepare(
  `UPDATE tasks SET status='queued', resume_session = COALESCE(resume_session, session_id)
    WHERE status IN ('running','paused')`,
).run();
if (recovered.changes) log.info(`Recovered ${recovered.changes} interrupted task(s) to the queue`);

if (PROJECT_ROOTS.length) {
  try { log.info(`Discovered ${syncDiscovered()} project(s) under ${PROJECT_ROOTS.join(', ')}`); } catch (e) { log.error('discover', e.message); }
}

const governor = new Governor({
  onVerdict: (v) => engine.onVerdict(v),
  onSelfKill: () => engine.selfKill(),
});

function prune() {
  try {
    const r = pruneOldData();
    if (r.tasks + r.alerts) log.info(`Pruned old data: ${JSON.stringify(r)}`);
  } catch (e) { log.error('prune', e.message); }
}
prune();
setInterval(prune, 24 * 60 * 60 * 1000).unref();

engine.start();
governor.start();
scheduler.start();
const server = startServer();

function shutdown(sig) {
  log.info(`Received ${sig}, shutting down`);
  // Never destroy in-flight work on restart: checkpoint it so it resumes later.
  try { engine.checkpointRunning({ reason: `conductor ${sig}`, alert: false }); } catch { /* best effort */ }
  try { governor.stop(); scheduler.stop(); engine.stop(); server.close(); } catch { /* best effort */ }
  setTimeout(() => process.exit(0), 400);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('uncaughtException', (e) => log.error('uncaught', e.stack || e.message));
process.on('unhandledRejection', (e) => log.error('unhandledRejection', String(e)));
