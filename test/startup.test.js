import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = /** @type {net.AddressInfo} */ (s.address()); s.close(() => resolve(port)); });
});

test('the daemon starts, serves the API, recovers interrupted work and shuts down on SIGTERM', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'conductor-start-'));
  const port = await freePort();
  // A nonexistent claude binary + a pre-paused queue: the daemon must never launch a real agent here.
  const env = {
    ...process.env, CONDUCTOR_HOME: home, CONDUCTOR_PORT: String(port), CONDUCTOR_ROOTS: '', CONDUCTOR_QUIET: '1',
    CLAUDE_BIN: path.join(home, 'no-such-claude'),
  };
  delete env.CONDUCTOR_CONFIG;

  // Seed a task that was "running" when the previous process died, and pause the queue.
  const seed = spawn(process.execPath, ['--input-type=module', '-e',
    `const { db, setSetting } = await import(${JSON.stringify(new URL('../src/db.js', import.meta.url).href)});
     setSetting('paused', true);
     db.prepare("INSERT INTO tasks(title,prompt,status,session_id) VALUES('t','p','running','sess-1')").run();`], { env });
  assert.equal(await new Promise((r) => seed.on('close', r)), 0);

  const child = spawn(process.execPath, ['src/index.js'], { cwd: root, env });
  child.stdout.resume(); child.stderr.resume();
  try {
    let health = null;
    for (let i = 0; i < 50 && !health; i++) {
      await new Promise((r) => setTimeout(r, 100));
      try { health = await (await fetch(`http://127.0.0.1:${port}/api/health`)).json(); } catch { /* not up yet */ }
    }
    assert.equal(health?.data?.status, 'ok');
    const tasks = (await (await fetch(`http://127.0.0.1:${port}/api/tasks`)).json()).data;
    const t = tasks.find((x) => x.title === 't');
    assert.equal(t.status, 'queued', 'interrupted task recovered to the queue');
    assert.equal(t.resume_session, 'sess-1', 'session carried forward for resume');
  } finally {
    child.kill('SIGTERM');
  }
  const code = await new Promise((r) => child.on('close', r));
  assert.equal(code, 0);
});
