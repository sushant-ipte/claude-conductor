import './_setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../src/db.js';
import * as groups from '../src/projects/groups.js';
import { getTask } from '../src/tasks.js';

function seedProjects() {
  db.prepare('DELETE FROM tasks').run();
  db.prepare('DELETE FROM groups').run();
  db.prepare('DELETE FROM projects').run();
  db.prepare("INSERT INTO projects(name,path,granted) VALUES('a','/roof/a',1)").run();
  db.prepare("INSERT INTO projects(name,path,granted) VALUES('b','/roof/b',0)").run();
  db.prepare("INSERT INTO projects(name,path,granted) VALUES('c','/other/c',1)").run();
  db.prepare("INSERT INTO projects(name,path,granted) VALUES('rooftop','/rooftop',1)").run(); // prefix trap
}

test('groupMembers: membership by directory prefix (not string prefix)', () => {
  seedProjects();
  const g = groups.createGroup({ name: 'Roof', path: '/roof/', mode: 'fanout' });
  assert.equal(g.path, '/roof', 'trailing slash normalised');
  const wm = groups.groupWithMembers(groups.getGroup(g.id));
  assert.deepEqual(wm.members.map((m) => m.name).sort(), ['a', 'b']);
  assert.equal(wm.grantedCount, 1);
});

test('runGroup fanout: granted vs all (forced flags)', () => {
  seedProjects();
  const g = groups.createGroup({ name: 'Roof', path: '/roof', mode: 'fanout' });
  const granted = groups.runGroup({ groupId: g.id, prompt: 'x', scope: 'granted' });
  assert.equal(granted.tasks.length, 1);
  assert.equal(granted.tasks[0].forced, 0);
  const all = groups.runGroup({ groupId: g.id, prompt: 'x', scope: 'all' });
  assert.equal(all.tasks.length, 2);
  assert.equal(all.tasks.find((t) => t.title.endsWith('b')).forced, 1, 'ungranted member is force-run under scope=all');
});

test('runGroup broad: requires grant, runs one forced task at the parent', () => {
  seedProjects();
  const g = groups.createGroup({ name: 'Roof', path: '/roof', mode: 'broad' });
  assert.throws(() => groups.runGroup({ groupId: g.id, prompt: 'x' }), /not granted/i);
  groups.updateGroup(g.id, { granted: 1 });
  const r = groups.runGroup({ groupId: g.id, prompt: 'cross-repo', cronId: null });
  assert.equal(r.mode, 'broad');
  const t = getTask(r.tasks[0].id);
  assert.equal(t.group_id, g.id);
  assert.equal(t.forced, 1);
  assert.equal(t.project_id, null);
});

test('runAcrossProjects: scope all force-runs ungranted', () => {
  seedProjects();
  assert.equal(groups.runAcrossProjects({ prompt: 'x', scope: 'granted' }).count, 3);
  const all = groups.runAcrossProjects({ prompt: 'x', scope: 'all' });
  assert.equal(all.count, 4);
  assert.equal(all.tasks.filter((t) => t.forced).length, 1);
  assert.throws(() => groups.runAcrossProjects({ prompt: ' ' }), /prompt/);
});
