import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const configUrl = new URL('../src/config.js', import.meta.url).href;
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

// Evaluate config.js in a fresh process with the given env, return the exports we care about.
function loadConfig(env) {
  const code = `import(${JSON.stringify(configUrl)}).then((c) => console.log(JSON.stringify({
    DATA_DIR: c.DATA_DIR, PORT: c.PORT, HOST: c.HOST, PROJECT_ROOTS: c.PROJECT_ROOTS,
    GLOBAL_WORKSPACE: c.GLOBAL_WORKSPACE, cpu: c.DEFAULTS.cpu_throttle, rules: c.DEFAULTS.standing_rules })))`;
  const clean = { ...process.env };
  for (const k of Object.keys(clean)) if (k.startsWith('CONDUCTOR_')) delete clean[k];
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env: { ...clean, ...env }, encoding: 'utf8', cwd: root });
  if (r.status !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout);
}

test('defaults: data dir under the home directory, nothing scanned, localhost only', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cfg-home-'));
  const c = loadConfig({ HOME: home });
  assert.equal(c.DATA_DIR, path.join(home, '.claude-conductor'));
  assert.equal(c.PORT, 7878);
  assert.equal(c.HOST, '127.0.0.1');
  assert.deepEqual(c.PROJECT_ROOTS, []);
  assert.equal(c.GLOBAL_WORKSPACE, path.join(home, '.claude-conductor', 'workspace'));
});

test('config file overrides defaults; env overrides the file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfg-'));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify({ port: 9000, projectRoots: ['/a', '/b'], settings: { cpu_throttle: 50, standing_rules: ['x'] } }));
  const c = loadConfig({ CONDUCTOR_HOME: dir, CONDUCTOR_CONFIG: file });
  assert.equal(c.PORT, 9000);
  assert.deepEqual(c.PROJECT_ROOTS, ['/a', '/b']);
  assert.equal(c.cpu, 50);
  assert.deepEqual(c.rules, ['x']);
  const e = loadConfig({ CONDUCTOR_HOME: dir, CONDUCTOR_CONFIG: file, CONDUCTOR_PORT: '9100', CONDUCTOR_ROOTS: '/c' });
  assert.equal(e.PORT, 9100);
  assert.deepEqual(e.PROJECT_ROOTS, ['/c']);
});

test('a malformed config file fails loudly', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfg-'));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, '{ nope');
  assert.throws(() => loadConfig({ CONDUCTOR_HOME: dir, CONDUCTOR_CONFIG: file }), /Invalid config file/);
});

test('the example config is valid JSON with known keys', () => {
  const ex = JSON.parse(fs.readFileSync(path.join(root, 'examples', 'config.example.json'), 'utf8'));
  assert.ok(Array.isArray(ex.projectRoots));
  assert.equal(typeof ex.settings, 'object');
});
