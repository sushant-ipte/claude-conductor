import fs from 'node:fs';
import path from 'node:path';
import { db, getSetting } from '../db.js';
import { PROJECT_ROOTS, DEFAULTS } from '../config.js';
import { emit } from '../events.js';

const PROJECT_MARKERS = [
  '.git', 'package.json', 'pyproject.toml', 'requirements.txt', 'go.mod',
  'Cargo.toml', 'pubspec.yaml', 'build.gradle', 'pom.xml', 'Gemfile', 'composer.json',
];

/**
 * Discover project directories under `roots` (max depth 3). A directory is a
 * project if it contains one of PROJECT_MARKERS; we do not descend into it.
 */
export function discover(roots = PROJECT_ROOTS) {
  const found = [];
  const walk = (dir, depth) => {
    if (depth > 3) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    if (PROJECT_MARKERS.some((m) => fs.existsSync(path.join(dir, m)))) {
      found.push({ name: path.basename(dir), path: dir });
      return;
    }
    for (const e of entries) {
      if (e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules') {
        walk(path.join(dir, e.name), depth + 1);
      }
    }
  };
  for (const root of roots) walk(root, 0);
  return found;
}

// Merge discovered projects into the DB as UNGRANTED so they appear in the UI.
export function syncDiscovered(roots = PROJECT_ROOTS) {
  const found = discover(roots);
  const insert = db.prepare('INSERT OR IGNORE INTO projects(name, path, granted) VALUES(?, ?, 0)');
  db.transaction((list) => { for (const p of list) insert.run(p.name, p.path); })(found);
  emit('projects');
  return found.length;
}

export function listProjects() {
  return db.prepare('SELECT * FROM projects ORDER BY granted DESC, name').all();
}
export function getProject(id) {
  return db.prepare('SELECT * FROM projects WHERE id = ?').get(id);
}

// The one rule that must always hold: only granted projects may be acted on.
export function assertGranted(id) {
  const p = getProject(id);
  if (!p) throw new Error(`Project ${id} not found`);
  if (!p.granted) throw new Error(`Project "${p.name}" is not granted access`);
  return p;
}

export function setGrant(id, granted) {
  db.prepare('UPDATE projects SET granted = ? WHERE id = ?').run(granted ? 1 : 0, id);
  emit('projects');
  return getProject(id);
}

export function updateProject(id, fields) {
  const editable = ['allowed_tools', 'disallowed_tools', 'notes', 'name', 'git_commit', 'git_push'];
  const sets = [], vals = [];
  for (const k of editable) {
    if (!(k in fields)) continue;
    let v = fields[k];
    if (k === 'git_commit' || k === 'git_push') v = v ? 1 : 0;
    if ((k === 'allowed_tools' || k === 'disallowed_tools') && !v) v = null; // blank = use defaults
    sets.push(`${k} = ?`); vals.push(v);
  }
  if (!sets.length) return getProject(id);
  vals.push(id);
  db.prepare(`UPDATE projects SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  emit('projects');
  return getProject(id);
}

export function addProject(name, dir) {
  if (!dir) throw new Error('A project path is required');
  const abs = path.resolve(dir);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) throw new Error(`Not a directory: ${abs}`);
  db.prepare('INSERT OR IGNORE INTO projects(name, path, granted) VALUES(?, ?, 0)').run(name || path.basename(abs), abs);
  emit('projects');
  return db.prepare('SELECT * FROM projects WHERE path = ?').get(abs);
}

export function deleteProject(id) {
  db.prepare('DELETE FROM projects WHERE id = ?').run(id);
  emit('projects');
}

// Split a policy string into rules. "Bash(git commit*)" contains a space, so a
// plain whitespace split would break it.
export const splitRules = (s) => (s || '').match(/[^\s(]+(\([^)]*\))?/g) || [];

/**
 * Effective tool policy for a project (falls back to the guarded defaults). The
 * per-project git toggles are authoritative: any git commit/push rule in the
 * base lists is stripped and re-added to allowed or disallowed to match them.
 * Pass project=null for group/global tasks (git commit and push both denied).
 */
export function toolPolicy(project) {
  const base = (k) => (project && project[k]) || getSetting(`default_${k}`) || DEFAULTS[`default_${k}`];
  const stripGit = (s) => splitRules(s).filter((t) => !/^Bash\(git (-C \* )?(commit|push)/i.test(t)).join(' ');
  const allowed = stripGit(base('allowed_tools'));
  const disallowed = stripGit(base('disallowed_tools'));
  const toAllow = [], toDeny = [];
  (project && project.git_commit ? toAllow : toDeny).push('Bash(git commit*)', 'Bash(git -C * commit*)');
  (project && project.git_push ? toAllow : toDeny).push('Bash(git push*)', 'Bash(git -C * push*)');
  return {
    allowed: `${allowed} ${toAllow.join(' ')}`.replace(/\s+/g, ' ').trim(),
    disallowed: `${disallowed} ${toDeny.join(' ')}`.replace(/\s+/g, ' ').trim(),
  };
}
