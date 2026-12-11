import './_setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { descendants, signalTree } from '../src/runner/proctree.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const state = (pid) => { try { return fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1][0]; } catch { return null; } };

// Mimics Claude Code's Bash tool: the task (own group) starts a job via setsid -> a different group.
test('pause/resume/kill reach a grandchild in its own process group', { skip: !fs.existsSync('/proc/self/stat') }, async () => {
  const task = spawn('bash', ['-c', 'setsid sleep 300 & wait'], { detached: true, stdio: 'ignore' });
  await sleep(300);
  const [gc] = descendants(task.pid).filter((p) => fs.readFileSync(`/proc/${p}/cmdline`, 'utf8').startsWith('sleep'));
  assert.ok(gc, 'grandchild found');
  assert.notEqual(fs.readFileSync(`/proc/${gc}/stat`, 'utf8').split(') ')[1].split(' ')[3], String(task.pid)); // other pgid

  signalTree(task, 'SIGSTOP'); await sleep(200);
  assert.equal(state(gc), 'T');
  signalTree(task, 'SIGCONT'); await sleep(200);
  assert.notEqual(state(gc), 'T');
  signalTree(task, 'SIGTERM'); await sleep(300);
  assert.ok(state(gc) === null || state(gc) === 'Z');
});

test('descendants of a missing /proc is empty', () => {
  assert.deepEqual(descendants(1, '/nonexistent-proc'), []);
});
