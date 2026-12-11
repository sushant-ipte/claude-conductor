import './_setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { buildClaudeArgs, classifyExit, spawnClaude } from '../src/runner/claude.js';
import { setSetting } from '../src/db.js';
import { HOME } from './_setup.js';

test('buildClaudeArgs: headless stream-json with policy, model, resume and plugin opt-out', () => {
  const args = buildClaudeArgs({
    prompt: 'hi', allowed: 'Read', disallowed: 'Bash(rm *)', model: 'm', resumeSessionId: 's1', disabledPlugins: ['x@y'],
  });
  assert.deepEqual(args.slice(0, 7), ['-p', 'hi', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'default']);
  const after = (flag) => args[args.indexOf(flag) + 1];
  assert.equal(after('--allowedTools'), 'Read');
  assert.equal(after('--disallowedTools'), 'Bash(rm *)');
  assert.equal(after('--model'), 'm');
  assert.equal(after('--resume'), 's1');
  assert.deepEqual(JSON.parse(after('--settings')), { enabledPlugins: { 'x@y': false } });
  assert.ok(!buildClaudeArgs({ prompt: 'p' }).includes('--resume'));
});

test('classifyExit: exit code is the authority; text only consulted on failure', () => {
  const base = { killed: false, code: 0, signal: null, sawError: false, endedOnDenial: false, maxTurns: false };
  assert.equal(classifyExit({ ...base, resultText: 'request timed out handling done' }), 'done');
  assert.equal(classifyExit({ ...base, killed: true }), 'cancelled');
  assert.equal(classifyExit({ ...base, endedOnDenial: true }), 'blocked');
  assert.equal(classifyExit({ ...base, maxTurns: true }), 'blocked');
  assert.equal(classifyExit({ ...base, resultText: 'I cannot proceed without your approval' }), 'blocked');
  assert.equal(classifyExit({ ...base, code: 1, stderr: 'ECONNRESET' }), 'transient');
  assert.equal(classifyExit({ ...base, code: 1, resultText: 'Claude usage limit reached' }), 'limit');
  assert.equal(classifyExit({ ...base, code: 1, resultText: 'syntax error' }), 'failed');
  assert.equal(classifyExit({ ...base, sawError: true }), 'failed');
});

test('spawnClaude parses a stream-json transcript from a fake claude binary', { skip: process.platform === 'win32' }, async () => {
  const bin = path.join(HOME, 'fake-claude.mjs');
  const lines = [
    { type: 'system', subtype: 'init', session_id: 'abc12345-session' },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'Working' }, { type: 'tool_use', name: 'Bash', input: { command: 'ls' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', content: 'file.txt', is_error: false }] } },
    { type: 'result', subtype: 'success', num_turns: 2, total_cost_usd: 0.01, result: '## Summary of work done\nListed files.' },
  ];
  fs.writeFileSync(bin, `#!/usr/bin/env node\n${lines.map((l) => `console.log(${JSON.stringify(JSON.stringify(l))});`).join('\n')}\n`, { mode: 0o755 });
  setSetting('claude_bin', bin);
  const events = [];
  const h = spawnClaude({ cwd: HOME, prompt: 'x', onEvent: (e) => events.push(e) });
  const v = await h.promise;
  setSetting('claude_bin', 'claude');
  assert.equal(v.status, 'done');
  assert.equal(v.sessionId, 'abc12345-session');
  assert.equal(v.cost, 0.01);
  assert.match(v.result, /Listed files/);
  assert.deepEqual(events.map((e) => e.kind), ['system', 'assistant', 'tool_use', 'tool_result', 'result']);
});

test('spawnClaude: a missing binary resolves as failed, not a throw', async () => {
  setSetting('claude_bin', path.join(HOME, 'does-not-exist'));
  const v = await spawnClaude({ cwd: HOME, prompt: 'x' }).promise;
  setSetting('claude_bin', 'claude');
  assert.equal(v.status, 'failed');
});
