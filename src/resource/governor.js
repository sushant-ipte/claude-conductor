import os from 'node:os';
import fs from 'node:fs';
import { getSetting } from '../db.js';
import { emit } from '../events.js';
import { log } from '../logger.js';
import { emulatorCpuMs } from '../runner/emulators.js';

// Reads CPU / memory / swap / load and decides whether the machine is free.
// States: idle   -> free to start tasks
//         busy   -> finish running work but start nothing new
//         heavy  -> suspend running tasks (SIGSTOP)
//         danger -> sustained extreme pressure: checkpoint and exit

function cpuSnapshot() {
  let idle = 0, total = 0;
  for (const c of os.cpus()) {
    for (const t of Object.values(c.times)) total += t;
    idle += c.times.idle;
  }
  return { idle, total };
}

let prevCpu = cpuSnapshot();
let prevEmu = new Map();

const emulatorAccounting = () => getSetting('emulator_reaper') !== 0;

// Machine CPU % minus what headless emulators used: a task's own emulator is its
// workload, not the user being busy.
function cpuPercent() {
  const now = cpuSnapshot();
  const emu = emulatorAccounting() ? emulatorCpuMs() : new Map();
  const dIdle = now.idle - prevCpu.idle;
  const dTotal = now.total - prevCpu.total;
  let dEmu = 0;
  for (const [pid, ms] of emu) if (prevEmu.has(pid)) dEmu += Math.max(0, ms - prevEmu.get(pid));
  prevCpu = now;
  prevEmu = emu;
  if (dTotal <= 0) return 0;
  return Math.max(0, Math.min(100, 100 * (1 - (dIdle + dEmu) / dTotal)));
}

// Swap from /proc/meminfo (Linux). Elsewhere zeros, which makes every swap check a no-op.
function swapSnapshot() {
  try {
    const txt = fs.readFileSync('/proc/meminfo', 'utf8');
    const kb = (key) => {
      const m = new RegExp(`^${key}:\\s+(\\d+)\\s*kB`, 'm').exec(txt);
      return m ? Number(m[1]) * 1024 : 0;
    };
    const total = kb('SwapTotal');
    return { total, used: Math.max(0, total - kb('SwapFree')) };
  } catch {
    return { total: 0, used: 0 };
  }
}

export function sample() {
  const cpu = cpuPercent();
  const totalMem = os.totalmem();
  const mem = (1 - os.freemem() / totalMem) * 100;
  const sw = swapSnapshot();
  const swap = sw.total > 0 ? (sw.used / sw.total) * 100 : 0;
  const load1 = os.loadavg()[0];
  const cores = os.cpus().length;
  return {
    cpu: Math.round(cpu),
    mem: Math.round(mem),
    swap: Math.round(swap),
    load1: Number(load1.toFixed(2)),
    loadNorm: Number((load1 / cores).toFixed(2)),
    cores,
    memUsedGb: Number(((totalMem - os.freemem()) / 1e9).toFixed(1)),
    memTotalGb: Number((totalMem / 1e9).toFixed(1)),
    ts: Date.now(),
  };
}

const THRESHOLD_KEYS = [
  'cpu_throttle', 'cpu_suspend', 'mem_throttle', 'mem_suspend', 'swap_throttle', 'swap_suspend',
  'load_throttle', 'self_kill_cpu', 'self_kill_mem', 'self_kill_swap',
];

/** Classify a sample. `cfg` defaults to the live settings; pass one to test. */
export function assess(s = sample(), cfg = Object.fromEntries(THRESHOLD_KEYS.map((k) => [k, getSetting(k)]))) {
  const swapActive = s.swap > 0;
  let state = 'idle';
  const reasons = [];
  if (s.cpu >= cfg.cpu_throttle) { state = 'busy'; reasons.push(`CPU ${s.cpu}%`); }
  if (s.mem >= cfg.mem_throttle) { state = 'busy'; reasons.push(`MEM ${s.mem}%`); }
  if (swapActive && cfg.swap_throttle != null && s.swap >= cfg.swap_throttle) { state = 'busy'; reasons.push(`SWAP ${s.swap}%`); }
  if (s.loadNorm >= cfg.load_throttle) { state = 'busy'; reasons.push(`load ${s.loadNorm}/core`); }
  if (s.cpu >= cfg.cpu_suspend || s.mem >= cfg.mem_suspend
      || (swapActive && cfg.swap_suspend != null && s.swap >= cfg.swap_suspend)) {
    state = 'heavy';
  }
  if ((s.cpu >= cfg.self_kill_cpu && s.mem >= cfg.self_kill_mem)
      || (swapActive && cfg.self_kill_swap != null && s.swap >= cfg.self_kill_swap)) {
    state = 'danger';
  }
  return { state, reasons, sample: s };
}

export class Governor {
  /** @param {{ onVerdict?: (v: any) => void, onSelfKill?: (v: any) => void }} [opts] */
  constructor({ onVerdict, onSelfKill } = {}) {
    this.onVerdict = onVerdict;
    this.onSelfKill = onSelfKill;
    this.last = null;
    this.timer = null;
    this.dangerSince = null;
  }
  start() {
    const tick = () => {
      const verdict = assess();
      this.last = verdict;
      emit('resource', verdict);
      if (verdict.state === 'danger') {
        if (!this.dangerSince) this.dangerSince = Date.now();
        const sustained = (Date.now() - this.dangerSince) / 1000;
        if (sustained >= (getSetting('self_kill_sustained_sec') || 120)) {
          log.warn(`Self-kill: extreme pressure sustained ${Math.round(sustained)}s`);
          this.onSelfKill?.(verdict);
        }
      } else {
        this.dangerSince = null;
      }
      this.onVerdict?.(verdict);
      this.timer = setTimeout(tick, getSetting('sample_interval_ms') || 3000);
    };
    tick();
  }
  stop() { clearTimeout(this.timer); }
  current() { return this.last || assess(); }
}
