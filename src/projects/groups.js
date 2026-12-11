import path from 'node:path';
import { db } from '../db.js';
import { emit } from '../events.js';
import { createTask } from '../tasks.js';
import { listProjects } from './registry.js';

// Groups club the repos under a parent directory. Membership is derived from the
// filesystem layout (a project is a member iff its path lives under the group's
// directory), so it updates automatically as projects are discovered or removed.

const clean = (dir) => path.resolve(String(dir)).replace(/\/+$/, '');

export function listGroups() {
  return db.prepare('SELECT * FROM groups ORDER BY name').all();
}
export function getGroup(id) {
  return db.prepare('SELECT * FROM groups WHERE id = ?').get(id);
}

export function createGroup({ name, path: dir, mode = 'fanout', granted = 0 }) {
  if (!dir) throw new Error('A group needs a parent directory path');
  const p = clean(dir);
  const info = db.prepare('INSERT INTO groups(name, path, mode, granted) VALUES(?,?,?,?)')
    .run(name || path.basename(p), p, mode === 'broad' ? 'broad' : 'fanout', granted ? 1 : 0);
  emit('groups');
  return getGroup(info.lastInsertRowid);
}

export function updateGroup(id, fields) {
  const sets = [], vals = [];
  for (const c of ['name', 'path', 'mode', 'granted']) {
    if (!(c in fields)) continue;
    let v = fields[c];
    if (c === 'granted') v = v ? 1 : 0;
    if (c === 'mode') v = v === 'broad' ? 'broad' : 'fanout';
    if (c === 'path') v = clean(v);
    sets.push(`${c} = ?`); vals.push(v);
  }
  if (sets.length) { vals.push(id); db.prepare(`UPDATE groups SET ${sets.join(', ')} WHERE id = ?`).run(...vals); }
  emit('groups');
  return getGroup(id);
}

export function deleteGroup(id) { db.prepare('DELETE FROM groups WHERE id = ?').run(id); emit('groups'); }

export function groupMembers(group) {
  const base = group.path.replace(/\/+$/, '');
  return listProjects().filter((p) => p.path === base || p.path.startsWith(`${base}/`));
}

export function groupWithMembers(group) {
  const members = groupMembers(group);
  return { ...group, members, memberCount: members.length, grantedCount: members.filter((m) => m.granted).length };
}

/**
 * Run a prompt against a group.
 *  - fanout: one guarded task per member repo (scope 'granted' | 'all').
 *  - broad : one task at the parent dir with access to every repo underneath
 *            (only when the group itself is granted).
 */
export function runGroup({ groupId, prompt, scope = 'granted', cronId = null }) {
  const group = getGroup(groupId);
  if (!group) throw new Error('Group not found');
  if (!prompt || !prompt.trim()) throw new Error('A prompt is required');
  const prefix = cronId ? '[cron] ' : '[group] ';

  if (group.mode === 'broad') {
    if (!group.granted) throw new Error(`Group "${group.name}" is broad-mode but not granted. Grant it to allow cross-repo access.`);
    const task = createTask({ title: `${prefix}${group.name} · broad`, prompt, groupId: group.id, forced: 1, cronId });
    return { mode: 'broad', tasks: [task] };
  }

  const members = groupMembers(group);
  const targets = scope === 'all' ? members : members.filter((m) => m.granted);
  if (!targets.length) throw new Error(scope === 'all' ? 'Group has no member projects' : 'No granted member projects (grant some, or use scope "all")');
  const tasks = targets.map((p) => createTask({
    projectId: p.id,
    title: `${prefix}${group.name} · ${p.name}`,
    prompt,
    cronId,
    forced: scope === 'all' && !p.granted ? 1 : 0, // scope 'all' explicitly bypasses the grant guard
  }));
  return { mode: 'fanout', scope, tasks };
}

// Run a prompt across every granted project (scope 'granted') or every known
// project (scope 'all', force-running ungranted ones).
export function runAcrossProjects({ prompt, scope = 'granted' }) {
  if (!prompt || !prompt.trim()) throw new Error('A prompt is required');
  const all = listProjects();
  const targets = scope === 'all' ? all : all.filter((p) => p.granted);
  if (!targets.length) throw new Error(scope === 'all' ? 'No projects known' : 'No granted projects to run on');
  const tasks = targets.map((p) => createTask({
    projectId: p.id, title: `[fleet] ${p.name}`, prompt, forced: scope === 'all' && !p.granted ? 1 : 0,
  }));
  return { scope, count: tasks.length, tasks };
}
