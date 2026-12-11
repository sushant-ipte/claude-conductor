import fs from 'node:fs';

// All live descendants of `root` (Linux /proc). Tools like Claude Code's Bash run
// commands in their OWN process group, so signalling only the task's group misses
// e.g. a backgrounded emulator or dev server. Returns [] where /proc is missing
// (macOS), leaving just the group signal.
export function descendants(root, procDir = '/proc') {
  const kids = new Map();
  let entries;
  try { entries = fs.readdirSync(procDir); } catch { return []; }
  for (const e of entries) {
    if (!/^\d+$/.test(e)) continue;
    try {
      // field 4 of /proc/<pid>/stat is ppid; comm (field 2) may contain spaces, so parse after the last ')'
      const stat = fs.readFileSync(`${procDir}/${e}/stat`, 'utf8');
      const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
      if (!kids.has(ppid)) kids.set(ppid, []);
      kids.get(ppid).push(Number(e));
    } catch { /* process exited mid-scan */ }
  }
  const out = [];
  const queue = [root];
  while (queue.length) for (const k of kids.get(queue.shift()) || []) { out.push(k); queue.push(k); }
  return out;
}

// Signal the task's process group AND every descendant outside it.
export function signalTree(child, sig) {
  const tree = descendants(child.pid); // collect before signalling: a kill reshapes the tree
  try { process.kill(-child.pid, sig); } catch { try { child.kill(sig); } catch { /* gone */ } }
  for (const pid of tree) { try { process.kill(pid, sig); } catch { /* gone */ } }
}
