import './_setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { db, setSetting } from '../src/db.js';
import { HOME } from './_setup.js';
import {
  discover, syncDiscovered, toolPolicy, splitRules, assertGranted, setGrant, updateProject, addProject,
} from '../src/projects/registry.js';

test('discover finds marked projects without descending into them', () => {
  const root = path.join(HOME, 'disc');
  fs.mkdirSync(path.join(root, 'a', '.git'), { recursive: true });
  fs.mkdirSync(path.join(root, 'a', 'nested'), { recursive: true });
  fs.writeFileSync(path.join(root, 'a', 'nested', 'package.json'), '{}');
  fs.mkdirSync(path.join(root, 'group', 'b'), { recursive: true });
  fs.writeFileSync(path.join(root, 'group', 'b', 'pyproject.toml'), '');
  fs.mkdirSync(path.join(root, 'node_modules', 'c'), { recursive: true });
  fs.writeFileSync(path.join(root, 'node_modules', 'c', 'package.json'), '{}');
  fs.mkdirSync(path.join(root, 'plain'), { recursive: true });
  assert.deepEqual(discover([root]).map((p) => p.name).sort(), ['a', 'b']);
  assert.equal(syncDiscovered([root]), 2);
  assert.ok(db.prepare("SELECT * FROM projects WHERE name='a'").get().granted === 0, 'discovered projects start locked');
});

test('grant guard', () => {
  const dir = fs.mkdtempSync(path.join(HOME, 'proj-'));
  const p = addProject('x', dir);
  assert.throws(() => assertGranted(p.id), /not granted/);
  setGrant(p.id, true);
  assert.equal(assertGranted(p.id).id, p.id);
  assert.throws(() => assertGranted(999999), /not found/);
  assert.throws(() => addProject('nope', path.join(HOME, 'missing-dir')), /Not a directory/);
});

test('splitRules keeps rules with spaces intact', () => {
  assert.deepEqual(splitRules('Read Bash(git commit*) Bash(npm run *)'), ['Read', 'Bash(git commit*)', 'Bash(npm run *)']);
  assert.deepEqual(splitRules(''), []);
});

test('toolPolicy: git toggles are authoritative over the base lists', () => {
  setSetting('default_allowed_tools', 'Read Bash(git push*)');
  setSetting('default_disallowed_tools', 'Bash(rm *) Bash(git commit*)');
  const none = toolPolicy({ git_commit: 0, git_push: 0 });
  assert.equal(none.allowed, 'Read');
  assert.match(none.disallowed, /Bash\(rm \*\) Bash\(git commit\*\) Bash\(git -C \* commit\*\) Bash\(git push\*\)/);
  const commit = toolPolicy({ git_commit: 1, git_push: 0 });
  assert.match(commit.allowed, /Bash\(git commit\*\)/);
  assert.doesNotMatch(commit.disallowed, /commit/);
  assert.match(commit.disallowed, /git push/);
  const both = toolPolicy({ git_commit: 1, git_push: 1 });
  assert.doesNotMatch(both.disallowed, /git/);
  const override = toolPolicy({ allowed_tools: 'Glob', disallowed_tools: 'Bash(make*)' });
  assert.match(override.allowed, /^Glob$/);
  assert.match(override.disallowed, /^Bash\(make\*\)/);
  const global = toolPolicy(null);
  assert.match(global.disallowed, /git commit/);
});

test('updateProject normalises toggles and blank policies', () => {
  const dir = fs.mkdtempSync(path.join(HOME, 'proj-'));
  const p = addProject('y', dir);
  const u = updateProject(p.id, { git_commit: true, allowed_tools: '', notes: 'n', bogus: 'ignored' });
  assert.equal(u.git_commit, 1);
  assert.equal(u.allowed_tools, null);
  assert.equal(u.notes, 'n');
});
