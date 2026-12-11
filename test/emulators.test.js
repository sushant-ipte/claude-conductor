import './_setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { headlessEmulators, reapEmulators, emulatorCpuMs } from '../src/runner/emulators.js';

const fakeProc = (procs) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proc-'));
  for (const [pid, argv] of Object.entries(procs)) {
    fs.mkdirSync(path.join(dir, pid));
    fs.writeFileSync(path.join(dir, pid, 'cmdline'), argv.join('\0') + '\0');
  }
  fs.mkdirSync(path.join(dir, 'self'));
  return dir;
};

test('finds headless emulators only, never windowed ones or other processes', () => {
  const dir = fakeProc({
    101: ['/sdk/emulator/qemu/linux-x86_64/qemu-system-x86_64-headless', '-avd', 'Test_Phone', '-no-window'],
    102: ['/sdk/emulator/qemu/linux-x86_64/qemu-system-x86_64', '-avd', 'CI', '-no-window', '-no-audio'],
    103: ['/sdk/emulator/qemu/linux-x86_64/qemu-system-x86_64', '-avd', 'Windowed'],
    104: ['/sdk/emulator/netsimd', '--host-dns=127.0.0.53'],
    105: ['bash', '-c', 'echo qemu-system-x86_64 -no-window'],
    106: ['/sdk/qemu-system-aarch64-headless'], // no -avd flag
  });
  assert.deepEqual(headlessEmulators(dir).sort((a, b) => a.pid - b.pid), [
    { pid: 101, avd: 'Test_Phone' }, { pid: 102, avd: 'CI' }, { pid: 106, avd: '?' },
  ]);
});

test('missing /proc returns nothing', () => {
  assert.deepEqual(headlessEmulators('/nonexistent-proc'), []);
});

test('reapEmulators stops a real orphaned headless emulator process', { skip: !fs.existsSync('/proc/self/cmdline') }, async () => {
  // argv[0] looks like the emulator; detached + unref mimics an orphan.
  const fake = spawn('bash', ['-c', 'exec -a qemu-system-x86_64-headless bash -c "sleep 300; :" _ -avd FakeAVD -no-window'], { detached: true, stdio: 'ignore' });
  fake.unref();
  await new Promise((r) => setTimeout(r, 300));
  const stopped = reapEmulators('test', { graceMs: 1000 });
  assert.ok(stopped.some((e) => e.pid === fake.pid && e.avd === 'FakeAVD'));
  await new Promise((r) => setTimeout(r, 500));
  let gone = false;
  try { process.kill(fake.pid, 0); } catch { gone = true; }
  if (!gone) gone = fs.readFileSync(`/proc/${fake.pid}/stat`, 'utf8').split(') ')[1][0] === 'Z';
  assert.ok(gone, 'fake emulator stopped');
});

test('emulatorCpuMs reads utime+stime of headless emulators only (name may contain spaces/parens)', () => {
  const dir = fakeProc({
    201: ['/sdk/qemu-system-x86_64-headless', '-avd', 'A', '-no-window'],
    202: ['/sdk/qemu-system-x86_64', '-avd', 'Windowed'],
  });
  const stat = (name, ut, st) => `201 (${name}) R 1 1 1 0 -1 0 0 0 0 0 ${ut} ${st} 0 0 20 0 1 0 0`;
  fs.writeFileSync(path.join(dir, '201', 'stat'), stat('qemu (x) y', 150, 50));
  fs.writeFileSync(path.join(dir, '202', 'stat'), stat('qemu', 999, 999));
  assert.deepEqual([...emulatorCpuMs(dir)], [[201, 2000]]);
});
