import path from 'node:path';
import os from 'node:os';

// Environment for the spawned `claude` CLI. Under a systemd user service PATH is
// minimal (/usr/bin:/bin) and misses where npm-global binaries live, so a bare
// spawn('claude') fails with ENOENT. `claude` is usually installed by the same
// node that runs conductor, so dirname(process.execPath) is the best anchor.
export function spawnEnv(extraEnv = {}) {
  const home = os.homedir();
  const candidates = [
    path.dirname(process.execPath),
    path.join(home, '.local', 'bin'),
    path.join(home, '.npm-global', 'bin'),
    path.join(home, 'bin'),
  ];
  const existing = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const seen = new Set();
  const PATH = [...candidates, ...existing]
    .filter((d) => d && !seen.has(d) && (seen.add(d), true))
    .join(path.delimiter);
  return { ...process.env, PATH, ...extraEnv };
}
