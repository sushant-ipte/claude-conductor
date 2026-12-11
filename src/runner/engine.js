import { spawn } from 'node:child_process';
import { db, getSetting } from '../db.js';
import { GLOBAL_WORKSPACE } from '../config.js';
import { emit } from '../events.js';
import { log } from '../logger.js';
import { spawnClaude } from './claude.js';
import { extractSummary, needsOperator, SUMMARY_INSTRUCTION } from './verdict.js';
import { nextQueued, getTask, setStatus, appendEvent } from '../tasks.js';
import { getProject, toolPolicy, splitRules } from '../projects/registry.js';
import { getGroup } from '../projects/groups.js';
import { raiseAlert, clearAlerts } from '../alerts.js';
import { headlessEmulators, reapEmulators, signalEmulators, capEmulators } from './emulators.js';

// ---------------------------------------------------------------------------
// Prompt scaffolding. Three task scopes:
//  - guarded: a project task, confined to that project's directory;
//  - broad:   a group task, may act on every repo under the group's directory;
//  - global:  no project/group; runs in the global workspace directory.
// ---------------------------------------------------------------------------

const COMMON_RULES =
  '- You cannot ask interactive questions. If you need an action that is not permitted '
  + '(installing a toolchain, publishing, deleting, signing, using secrets you lack), STOP and '
  + 'explain in plain language exactly what you need and why. Do not attempt workarounds.\n'
  + '- Never read or transcribe secrets (keys, tokens, passwords, .env values) into any output.\n'
  + '- Prefer small, safe, well-documented changes. When unsure, stop and explain.\n';

export function scopeInstructions({ project, group, workspace = GLOBAL_WORKSPACE }) {
  const head = 'You are being driven headlessly by a local orchestrator in GUARDED mode.\n';
  if (group) {
    return head
      + `- You are operating on a GROUP of repositories under the parent directory: ${group.path}\n`
      + '- You MAY read and modify any repository UNDER that directory. NEVER touch anything outside it.\n'
      + '- Keep each change scoped and consistent within the repo it belongs to.\n'
      + COMMON_RULES;
  }
  if (project) {
    return head + '- Act ONLY within the current project directory. Never touch other projects.\n' + COMMON_RULES;
  }
  return head
    + `- This is a global task. Work inside ${workspace} unless the task explicitly names other paths; `
    + 'never modify unrelated projects.\n'
    + COMMON_RULES;
}

// Per-project git toggles, spelled out so the agent knows exactly what it may do.
export function gitInstructions(project) {
  const commit = !!(project && project.git_commit);
  const push = !!(project && project.git_push);
  const style = 'use a plain, descriptive commit message';
  if (push && commit) return `- Git: You MAY commit and push. When you commit, ${style}.\n`;
  if (commit) return `- Git: You MAY commit, but NEVER push to any remote. When you commit, ${style}.\n`;
  return '- Git: Do NOT commit or push. Leave changes in the working tree for the operator to review.\n';
}

// Scheduled runs must not leave servers or containers behind.
export const CRON_CLEANUP_RULE =
  '- Cleanup: any server, dev server, watcher or container you START in this run '
  + '(npm run dev/start, node/python servers, docker run, docker compose up, etc.) you MUST stop before you finish. '
  + 'Leave nothing you started running, even when the task fails. Never stop processes you did not start.\n';

/** Assemble the full prompt for a task. Pure, so it is unit-testable. */
export function buildPrompt({ task, project = null, group = null, standingRules = [], workspace = GLOBAL_WORKSPACE }) {
  const rules = (Array.isArray(standingRules) ? standingRules : []).filter(Boolean);
  const standing = scopeInstructions({ project, group, workspace })
    + gitInstructions(group ? null : project)
    + (task.cron_id ? CRON_CLEANUP_RULE : '')
    + (rules.length ? `\n## Standing rules\n${rules.map((r) => `- ${r}`).join('\n')}\n` : '');
  const resuming = task.resume_session
    ? '\n## Resuming\nYou are resuming an earlier session for this task (it may have been paused to free machine '
      + 'resources). Continue from where you left off; do not redo work already completed.\n'
    : '';
  const teaching = task.teaching ? `\n## Operator guidance for this task\n${task.teaching}\n` : '';
  return `${standing}${resuming}${teaching}\n## Task\n${task.prompt}${SUMMARY_INSTRUCTION}`;
}

// Another parallel task only when the queue is long, RAM is plentiful, and the
// newest task has run long enough (60s) for its RAM use to show in the sample.
export function allowExtraSlot({ slots, queued, memPct, minQueue, minFreeMem, now = Date.now() }) {
  if (!slots.length) return true;
  // A task paused for load must finish first, not be starved by new work.
  if (slots.some((r) => r.suspended && !r.manualPaused)) return false;
  if (queued <= minQueue) return false;
  if (memPct == null || 100 - memPct < minFreeMem) return false;
  return now - Math.max(...slots.map((r) => r.startedAt)) >= 60_000;
}

// Resume a load-paused task as soon as new work could start (state idle), not
// only below cpu_resume — otherwise new tasks would win the in-between CPU band.
export const calmEnoughToResume = (verdict, resumeBelow) =>
  verdict.state === 'idle' || (verdict.sample?.cpu ?? 100) < resumeBelow;

/** Remove `rules` from a policy string and append them to another. Pure. */
export function approveRules({ allowed, disallowed, approve }) {
  const add = splitRules(approve);
  const deny = splitRules(disallowed).filter((r) => !add.includes(r));
  const allow = splitRules(allowed);
  for (const r of add) if (!allow.includes(r)) allow.push(r);
  return { allowed: allow.join(' '), disallowed: deny.join(' ') };
}

export class Engine {
  constructor({ spawnRunner = spawnClaude } = {}) {
    this.spawnRunner = spawnRunner;
    this.slots = []; // [{ taskId, projectId, handle, suspended, manualPaused, startedAt }]
    this.verdict = { state: 'idle', reasons: [] };
    this.loopTimer = null;
    this.heavySince = null;
    this.emuSeenSince = null;
    this.sleepLock = null;
    this.checkpointed = new Set(); // task ids saved mid-run (their finalizer stands down)
  }

  start() {
    const loop = () => {
      try { this.tick(); } catch (e) { log.error('engine tick', e.message); }
      this.syncSleepLock();
      this.loopTimer = setTimeout(loop, 1500);
    };
    loop();
    log.info('Engine started');
  }
  stop() { clearTimeout(this.loopTimer); this.releaseSleepLock(); }

  // While a task runs, hold a systemd-inhibit sleep lock (Linux, optional) so
  // idle-suspend doesn't freeze work mid-run.
  syncSleepLock() {
    const want = this.slots.length > 0 && !!getSetting('inhibit_sleep');
    if (want && !this.sleepLock) {
      this.sleepLock = spawn('systemd-inhibit', ['--what=sleep:idle', '--who=claude-conductor',
        '--why=Running a task', '--mode=block', 'sleep', 'infinity'], { stdio: 'ignore', detached: true });
      this.sleepLock.on('error', (e) => { log.warn('sleep lock unavailable', e.message); });
      this.sleepLock.on('exit', () => { this.sleepLock = null; });
    } else if (!want) this.releaseSleepLock();
  }
  releaseSleepLock() {
    if (!this.sleepLock) return;
    try { process.kill(-this.sleepLock.pid); } catch { /* gone */ }
    this.sleepLock = null;
  }

  get running() { return this.slots[0] || null; }
  slotOf(id) { return this.slots.find((r) => r.taskId === id) || null; }
  isRunning(id) { return !!this.slotOf(id); }

  emulatorsEnabled() { return getSetting('emulator_reaper') !== 0; }
  freezeEmulators(sig) { if (this.emulatorsEnabled()) signalEmulators(sig); }

  /**
   * Called by the governor on each sample. Two-stage load response:
   *  1. heavy  -> SIGSTOP running tasks (instant, frees CPU, keeps RAM, no token cost);
   *               SIGCONT when calm so the session continues seamlessly.
   *  2. sustained heavy -> checkpoint: save the session id, kill the process to
   *               free RAM, re-queue the task to resume the same session later.
   */
  onVerdict(verdict) {
    this.verdict = verdict;
    if (!this.slots.length) { this.heavySince = null; this.sweepEmulators(); return; }
    if (this.emulatorsEnabled()) capEmulators(getSetting('emulator_max_cores') ?? 4);
    const resumeBelow = getSetting('cpu_resume') || 60;
    const heavy = verdict.state === 'heavy' || verdict.state === 'danger';

    if (heavy) {
      for (const r of this.slots) {
        if (r.suspended) continue;
        r.handle.suspend();
        this.freezeEmulators('SIGSTOP');
        r.suspended = true;
        setStatus(r.taskId, 'paused');
        appendEvent(r.taskId, 'system', `Suspended: machine busy (${verdict.reasons.join(', ')})`);
        raiseAlert('warn', `Paused running task — machine under load (${verdict.reasons.join(', ')})`);
      }
      if (!this.heavySince) this.heavySince = Date.now();
      if ((Date.now() - this.heavySince) / 1000 >= (getSetting('checkpoint_after_sec') || 30)) this.checkpointRunning();
    } else {
      this.heavySince = null;
      for (const r of this.slots) {
        if (!r.suspended || r.manualPaused || !calmEnoughToResume(verdict, resumeBelow)) continue;
        this.freezeEmulators('SIGCONT');
        r.handle.resume();
        r.suspended = false;
        setStatus(r.taskId, 'running');
        appendEvent(r.taskId, 'system', 'Resumed: machine idle again');
        clearAlerts('warn');
      }
    }
  }

  // No task is running: a headless emulator still up past the grace period is an
  // orphan (it would also keep the machine "busy" forever). Stop it.
  sweepEmulators() {
    if (!this.emulatorsEnabled()) return;
    if (!headlessEmulators().length) { this.emuSeenSince = null; return; }
    if (!this.emuSeenSince) this.emuSeenSince = Date.now();
    if ((Date.now() - this.emuSeenSince) / 1000 < (getSetting('emulator_idle_grace_sec') ?? 600)) return;
    this.stopEmulators('still running with no task active');
    this.emuSeenSince = null;
  }
  stopEmulators(reason) {
    if (!this.emulatorsEnabled()) return;
    const stopped = reapEmulators(reason);
    if (stopped.length) raiseAlert('info', `Stopped ${stopped.length} background emulator(s) (${stopped.map((e) => e.avd).join(', ')}): ${reason}`);
  }

  pauseRunning(id) {
    const r = id == null ? this.running : this.slotOf(id);
    if (!r || r.suspended) return false;
    r.handle.suspend();
    this.freezeEmulators('SIGSTOP');
    r.suspended = true;
    r.manualPaused = true;
    setStatus(r.taskId, 'paused');
    appendEvent(r.taskId, 'system', 'Paused by operator');
    return true;
  }
  resumeRunning(id) {
    const r = id == null ? this.running : this.slotOf(id);
    if (!r || !r.suspended) return false;
    this.freezeEmulators('SIGCONT');
    r.handle.resume();
    r.suspended = false;
    r.manualPaused = false;
    setStatus(r.taskId, 'running');
    appendEvent(r.taskId, 'system', 'Resumed by operator');
    return true;
  }

  // Save every in-progress session and free its resources; it resumes when idle.
  checkpointRunning({ reason = 'under load', alert = true } = {}) {
    if (!this.slots.length) return;
    for (const { taskId, handle } of this.slots) {
      const sid = handle.sessionId();
      this.checkpointed.add(taskId);
      try { handle.resume(); } catch { /* gone */ } // SIGCONT first so SIGTERM is delivered
      this.freezeEmulators('SIGCONT');
      try { handle.kill(); } catch { /* gone */ }
      setStatus(taskId, 'queued', { resume_session: sid || null, blocked_reason: null });
      appendEvent(taskId, 'system', `Checkpointed (${reason}) — session ${sid ? sid.slice(0, 8) : '?'} saved; will resume when idle`);
    }
    if (alert) raiseAlert('warn', 'Saved an in-progress task and freed resources — it will resume when the machine is idle.');
    this.slots = [];
    this.heavySince = null;
  }

  grantedIds() {
    return new Set(db.prepare('SELECT id FROM projects WHERE granted = 1').all().map((r) => r.id));
  }

  canStartNew() {
    if (getSetting('paused')) return false;
    if (this.verdict.state !== 'idle') return false;
    if (!this.slots.length) return true;
    return allowExtraSlot({
      slots: this.slots,
      queued: db.prepare("SELECT COUNT(*) n FROM tasks WHERE status='queued'").get().n,
      memPct: this.verdict.sample?.mem,
      minQueue: getSetting('parallel_min_queue') ?? 5,
      minFreeMem: getSetting('parallel_min_free_mem') ?? 45,
    });
  }

  tick() {
    if (!this.canStartNew()) return null;
    const busy = new Set(this.slots.map((r) => r.projectId).filter((x) => x != null));
    const task = nextQueued(this.grantedIds(), busy);
    if (!task) return null;
    return this.startTask(task);
  }

  async startTask(task) {
    const project = task.project_id ? getProject(task.project_id) : null;
    const group = task.group_id ? getGroup(task.group_id) : null;
    // Grant guard: only granted projects, unless the task was explicitly forced.
    if (task.project_id && !task.forced && (!project || !project.granted)) {
      setStatus(task.id, 'blocked', {
        blocked_reason: 'Project is not granted access. Grant it to proceed.',
        finished_at: new Date().toISOString(),
      });
      return;
    }
    if (group && group.mode === 'broad' && !group.granted) {
      setStatus(task.id, 'blocked', { blocked_reason: 'Broad group is not granted access.', finished_at: new Date().toISOString() });
      return;
    }
    const cwd = group ? group.path : (project ? project.path : GLOBAL_WORKSPACE);
    const policy = toolPolicy(group ? null : project);
    const prompt = buildPrompt({ task, project, group, standingRules: getSetting('standing_rules') || [] });

    let handle;
    try {
      handle = this.spawnRunner({
        cwd,
        prompt,
        model: getSetting('claude_model') || undefined,
        allowed: policy.allowed,
        disallowed: policy.disallowed,
        permissionMode: 'default',
        resumeSessionId: task.resume_session || undefined,
        disabledPlugins: getSetting('task_disabled_plugins') || [],
        onEvent: ({ kind, text }) => appendEvent(task.id, kind, text),
      });
    } catch (e) {
      setStatus(task.id, 'failed', { error: `Could not start: ${e.message}`, finished_at: new Date().toISOString() });
      return;
    }

    const slot = { taskId: task.id, projectId: task.project_id, handle, suspended: false, manualPaused: false, startedAt: Date.now() };
    this.slots.push(slot);
    setStatus(task.id, 'running', { started_at: new Date().toISOString(), session_id: handle.sessionId() || null });
    appendEvent(task.id, 'system', `Started in ${cwd}`);
    log.info(`Task ${task.id} started: ${task.title}`);

    let verdict;
    try { verdict = await handle.promise; } catch (e) { verdict = { status: 'failed', error: e.message }; }
    this.slots = this.slots.filter((r) => r !== slot);
    // Checkpointed mid-run: already re-queued, don't overwrite with the kill's verdict.
    if (this.checkpointed.has(task.id)) { this.checkpointed.delete(task.id); return; }
    // Emulators a task started don't die with it; stop them once nothing else runs.
    if (!this.slots.length) this.stopEmulators(`task #${task.id} ended`);
    this.finalize(task, verdict, handle.sessionId());
  }

  // Map a run verdict onto the task's next state.
  finalize(task, verdict, sid) {
    const finished_at = new Date().toISOString();
    const rawResult = (verdict.result || '').trim();
    const headingSummary = extractSummary(rawResult);
    const summary = headingSummary || (rawResult ? rawResult.slice(0, 4000) : '');
    const requeueLater = (backoffSec, extra) => {
      setStatus(task.id, 'paused', { resume_session: sid || task.resume_session || null, session_id: sid, error: null, ...extra });
      setTimeout(() => {
        const cur = getTask(task.id);
        if (cur && cur.status === 'paused') setStatus(task.id, 'queued');
      }, backoffSec * 1000).unref?.();
    };

    if (verdict.status === 'done' || (verdict.status === 'failed' && headingSummary)) {
      if (!summary) {
        setStatus(task.id, 'failed', { error: 'Finished without any summary or output', result: rawResult, session_id: sid, finished_at });
      } else {
        setStatus(task.id, 'done', { result: rawResult, summary, cost_usd: verdict.cost ?? null, session_id: sid, finished_at });
        if (verdict.status !== 'done') appendEvent(task.id, 'system', 'Marked done: a work summary was produced despite a non-clean exit');
        const op = needsOperator(summary);
        if (op) raiseAlert('warn', `Task #${task.id} needs you: ${op.slice(0, 200)}`);
      }
    } else if (verdict.status === 'blocked') {
      setStatus(task.id, 'blocked', { blocked_reason: verdict.blockedReason || rawResult || 'Needs approval/guidance', result: rawResult, summary, session_id: sid, finished_at });
      raiseAlert('warn', `Task #${task.id} blocked: ${(verdict.blockedReason || '').slice(0, 120)}`);
    } else if (verdict.status === 'cancelled') {
      setStatus(task.id, 'cancelled', { session_id: sid, finished_at });
    } else if (verdict.status === 'limit') {
      setStatus(task.id, 'failed', { error: 'Hit a usage/token/context limit — re-queue it later', result: rawResult, summary, session_id: sid, finished_at });
      raiseAlert('warn', `Task #${task.id} hit a usage/token limit.`);
    } else if (verdict.status === 'transient') {
      const max = getSetting('max_retries') ?? 3;
      const retries = (task.retries || 0) + 1;
      if (retries <= max) {
        const backoff = (getSetting('retry_backoff_sec') || 30) * 2 ** (retries - 1);
        requeueLater(backoff, { retries });
        appendEvent(task.id, 'system', `Transient error — retry ${retries}/${max} in ${backoff}s (resuming session)`);
      } else {
        setStatus(task.id, 'failed', { error: `Gave up after ${max} transient retries`, result: rawResult, summary, session_id: sid, finished_at });
      }
    } else {
      // Genuine failure. A cron with retry_on_fail re-queues it (resuming the session).
      const cron = task.cron_id ? db.prepare('SELECT retry_on_fail FROM crons WHERE id = ?').get(task.cron_id) : null;
      const failMax = cron?.retry_on_fail || 0;
      const attempt = (task.retries || 0) + 1;
      if (failMax && attempt <= failMax) {
        requeueLater(getSetting('retry_backoff_sec') || 30, { retries: attempt });
        appendEvent(task.id, 'system', `Run failed — auto-restarting ${attempt}/${failMax}`);
      } else {
        setStatus(task.id, 'failed', { error: verdict.error || verdict.stderr || 'failed', result: rawResult, summary, session_id: sid, finished_at });
      }
    }
    log.info(`Task ${task.id} -> ${getTask(task.id)?.status}`);
  }

  /**
   * Teach a blocked task and continue (resume the same session). approveTools
   * adds rules to the project's allow-list and removes them from its deny-list.
   * @param {number} taskId
   * @param {string} [teaching]
   * @param {{ approveTools?: string }} [opts]
   */
  teachAndContinue(taskId, teaching, { approveTools } = {}) {
    const t = getTask(taskId);
    if (!t || t.status !== 'blocked') throw new Error('Task is not blocked');
    if (approveTools && t.project_id) {
      const project = getProject(t.project_id);
      const next = approveRules({
        allowed: project.allowed_tools || getSetting('default_allowed_tools'),
        disallowed: project.disallowed_tools || getSetting('default_disallowed_tools'),
        approve: approveTools,
      });
      db.prepare('UPDATE projects SET allowed_tools = ?, disallowed_tools = ? WHERE id = ?').run(next.allowed, next.disallowed, t.project_id);
    }
    let teachText = teaching || t.teaching || '';
    if (approveTools) {
      teachText = `The operator has now APPROVED these tool(s): ${approveTools}. `
        + 'Your earlier attempt was blocked ONLY by permissions, which are now granted. '
        + 'Retry that exact action now and continue the task.'
        + (teachText ? `\n${teachText}` : '');
    }
    setStatus(taskId, 'queued', {
      teaching: teachText,
      resume_session: t.session_id || t.resume_session || null,
      blocked_reason: null,
      finished_at: null,
    });
    appendEvent(taskId, 'system', `Operator taught & re-queued${approveTools ? ` (approved: ${approveTools})` : ''}`);
    emit('tasks');
    return getTask(taskId);
  }

  cancelRunning(id) {
    for (const r of this.slots) {
      if (id != null && r.taskId !== id) continue;
      try { r.handle.resume(); } catch { /* gone */ }
      r.handle.kill();
      appendEvent(r.taskId, 'system', 'Cancelled by operator');
    }
  }

  // Graceful self-kill under sustained extreme load: checkpoint, then exit so a
  // supervisor (systemd, pm2, ...) restarts us once resources free up.
  selfKill() {
    this.checkpointRunning({ reason: 'self-kill under extreme load', alert: false });
    if (this.emulatorsEnabled()) reapEmulators('conductor self-kill');
    raiseAlert('critical', 'Conductor exited to free resources under extreme load. Running work was checkpointed.');
    log.warn('Exiting for self-kill');
    setTimeout(() => process.exit(0), 300);
  }
}

export const engine = new Engine();
