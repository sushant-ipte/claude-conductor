import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { log } from '../logger.js';

// Headless Android emulators started by a task can outlive it: the task's shell
// backgrounds the emulator and exits, so it reparents to init and escapes the
// task's process tree. An orphan like that can hold several cores for hours and
// keep the governor from ever seeing "idle" again, stalling the queue.
// Windowed emulators (opened by a human) are always left alone.

export function headlessEmulators(procDir = '/proc') {
  const out = [];
  let entries;
  try { entries = fs.readdirSync(procDir); } catch { return out; }
  for (const e of entries) {
    if (!/^\d+$/.test(e)) continue;
    try {
      const args = fs.readFileSync(`${procDir}/${e}/cmdline`, 'utf8').split('\0');
      if (!/qemu-system-/.test(args[0] || '')) continue;
      if (!args.includes('-no-window') && !/-headless$/.test(args[0])) continue;
      const i = args.indexOf('-avd');
      out.push({ pid: Number(e), avd: (i >= 0 && args[i + 1]) || '?' });
    } catch { /* exited mid-scan */ }
  }
  return out;
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

// SIGTERM (clean emulator shutdown), then SIGKILL whatever is left after graceMs.
export function reapEmulators(reason, { procDir = '/proc', graceMs = 15000 } = {}) {
  const found = headlessEmulators(procDir);
  for (const { pid, avd } of found) {
    try {
      process.kill(pid, 'SIGCONT');
      process.kill(pid, 'SIGTERM');
      log.warn(`Stopped headless emulator ${avd} (pid ${pid}): ${reason}`);
    } catch { /* gone */ }
    setTimeout(() => { if (alive(pid)) try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }, graceMs).unref();
  }
  return found;
}

// Freeze/thaw headless emulators together with a suspended task; otherwise the
// emulator keeps the CPU busy and the task can never resume.
export function signalEmulators(sig, procDir = '/proc') {
  for (const { pid } of headlessEmulators(procDir)) try { process.kill(pid, sig); } catch { /* gone */ }
}

// Total CPU time (ms) used so far by each headless emulator, from
// /proc/<pid>/stat utime+stime (USER_HZ=100 ticks). The governor subtracts this
// from machine CPU: a task's own emulator is its workload, not the user being busy.
export function emulatorCpuMs(procDir = '/proc') {
  const out = new Map();
  for (const { pid } of headlessEmulators(procDir)) {
    try {
      const f = fs.readFileSync(`${procDir}/${pid}/stat`, 'utf8');
      const rest = f.slice(f.lastIndexOf(')') + 2).split(' '); // rest[0] is field 3 (state)
      out.set(pid, (Number(rest[11]) + Number(rest[12])) * 10); // fields 14+15
    } catch { /* exited mid-scan */ }
  }
  return out;
}

// Pin each headless emulator (all threads) to the first `cores` CPUs (Linux taskset).
const pinned = new Set();
export function capEmulators(cores) {
  if (!cores) return;
  for (const { pid, avd } of headlessEmulators()) {
    if (pinned.has(pid)) continue;
    pinned.add(pid);
    try {
      execFileSync('taskset', ['-a', '-p', '-c', `0-${cores - 1}`, String(pid)], { stdio: 'ignore' });
      log.info(`Capped headless emulator ${avd} (pid ${pid}) to ${cores} cores`);
    } catch (e) { log.warn(`Could not cap emulator ${pid}: ${e.message}`); }
  }
}
