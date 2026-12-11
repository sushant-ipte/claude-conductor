import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { getSetting } from '../db.js';
import { log } from '../logger.js';
import { spawnEnv } from './env.js';
import { signalTree } from './proctree.js';
import {
  looksDenied, looksTransient, looksTokenExceeded, selfReportsBlocked,
} from './verdict.js';

/** Build the argv for a headless Claude Code run. Pure, so it is testable. */
export function buildClaudeArgs({
  prompt, allowed, disallowed, permissionMode = 'default', resumeSessionId, model, disabledPlugins = [],
}) {
  const args = ['-p', prompt, '--output-format', 'stream-json', '--verbose', '--permission-mode', permissionMode];
  if (disabledPlugins.length) {
    args.push('--settings', JSON.stringify({ enabledPlugins: Object.fromEntries(disabledPlugins.map((p) => [p, false])) }));
  }
  if (allowed) args.push('--allowedTools', allowed);
  if (disallowed) args.push('--disallowedTools', disallowed);
  if (model) args.push('--model', model);
  if (resumeSessionId) args.push('--resume', resumeSessionId);
  return args;
}

/**
 * Decide a run's status from what the stream told us. Pure.
 * The CLI's exit code and result subtype are the authority on success; text is
 * only inspected after an actual failure, so a summary that merely mentions
 * "timeout" or "tokens" can never be misread.
 */
export function classifyExit({
  killed, code, signal, sawError, endedOnDenial, maxTurns, resultText = '', stderr = '',
}) {
  if (killed || signal === 'SIGTERM' || signal === 'SIGKILL') return 'cancelled';
  if (endedOnDenial || maxTurns || (code === 0 && selfReportsBlocked(resultText))) return 'blocked';
  if (code !== 0 || sawError) {
    const hay = `${resultText} ${stderr}`;
    if (looksTokenExceeded(hay)) return 'limit';
    return looksTransient(hay) ? 'transient' : 'failed';
  }
  return 'done';
}

/**
 * Spawn Claude Code headlessly and stream its events. Returns a handle with
 * lifecycle controls (suspend/resume/kill) and a promise of the final verdict.
 */
export function spawnClaude({
  cwd, prompt, allowed, disallowed, permissionMode = 'default', resumeSessionId, model, onEvent,
  disabledPlugins = [],
}) {
  const bin = getSetting('claude_bin') || 'claude';
  const args = buildClaudeArgs({ prompt, allowed, disallowed, permissionMode, resumeSessionId, model, disabledPlugins });
  const child = spawn(bin, args, {
    cwd,
    detached: true, // own process group so the whole tree can be SIGSTOP/SIGCONT'd
    env: spawnEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let sessionId = resumeSessionId || null;
  let resultText = '';
  let cost = null;
  let sawError = false;
  let endedOnDenial = false;
  let maxTurns = false;
  let blockedReason = null;
  let numTurns = 0;
  let killed = false;

  const emit = (kind, text) => onEvent?.({ kind, text });

  readline.createInterface({ input: child.stdout }).on('line', (raw) => {
    const line = raw.trim();
    if (!line) return;
    let ev;
    try { ev = JSON.parse(line); } catch { emit('stderr', line); return; }

    if (ev.type === 'system') {
      if (ev.session_id) sessionId = ev.session_id;
      emit('system', ev.subtype === 'init' ? `session ${ev.session_id?.slice(0, 8)} started` : (ev.subtype || 'system'));
    } else if (ev.type === 'assistant') {
      for (const c of ev.message?.content || []) {
        if (c.type === 'text' && c.text) emit('assistant', c.text);
        else if (c.type === 'tool_use') emit('tool_use', `${c.name} ${c.input ? JSON.stringify(c.input).slice(0, 400) : ''}`);
      }
    } else if (ev.type === 'user') {
      for (const c of ev.message?.content || []) {
        if (c.type !== 'tool_result') continue;
        const txt = typeof c.content === 'string'
          ? c.content
          : Array.isArray(c.content) ? c.content.map((x) => x.text || '').join('') : '';
        if (c.is_error && looksDenied(txt)) {
          // Latch the denial; a later successful tool call means the model recovered.
          endedOnDenial = true;
          blockedReason = txt.slice(0, 500);
        } else if (!c.is_error) {
          endedOnDenial = false;
        }
        emit('tool_result', txt.slice(0, 1000));
      }
    } else if (ev.type === 'result') {
      numTurns = ev.num_turns || numTurns;
      if (ev.session_id) sessionId = ev.session_id;
      if (typeof ev.total_cost_usd === 'number') cost = ev.total_cost_usd;
      resultText = ev.result || '';
      if (ev.subtype === 'error_during_execution') sawError = true;
      if (ev.subtype === 'error_max_turns') {
        maxTurns = true;
        if (!blockedReason) blockedReason = 'Hit max turns without finishing — extend or give guidance.';
      }
      emit('result', `${ev.subtype || 'done'} (${numTurns} turns${cost != null ? `, $${cost.toFixed(4)}` : ''})`);
    }
  });

  let stderrBuf = '';
  child.stderr.on('data', (d) => {
    const s = d.toString();
    stderrBuf += s;
    emit('stderr', s.trim());
  });

  const promise = new Promise((resolve) => {
    child.on('close', (code, signal) => {
      const status = classifyExit({
        killed, code, signal, sawError, endedOnDenial, maxTurns, resultText, stderr: stderrBuf,
      });
      if (status === 'blocked') blockedReason = (endedOnDenial && blockedReason) ? blockedReason : (blockedReason || resultText.slice(0, 500));
      resolve({ status, result: resultText, blockedReason, sessionId, cost, code, signal, stderr: stderrBuf.slice(-2000) });
    });
    child.on('error', (err) => {
      log.error('claude spawn error', err.message);
      resolve({ status: 'failed', result: '', error: err.message, sessionId, cost: null });
    });
  });

  const signalGroup = (sig) => signalTree(child, sig);
  return {
    child,
    pid: child.pid,
    sessionId: () => sessionId,
    suspend: () => signalGroup('SIGSTOP'),
    resume: () => signalGroup('SIGCONT'),
    kill: () => { killed = true; signalGroup('SIGTERM'); },
    promise,
  };
}
