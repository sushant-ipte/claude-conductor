import './_setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../src/db.js';
import { allowExtraSlot, calmEnoughToResume } from '../src/runner/engine.js';
import { createTask, nextQueued } from '../src/tasks.js';

const now = 1_000_000;
const warm = { startedAt: now - 120_000 };
const base = { slots: [warm], queued: 6, memPct: 50, minQueue: 5, minFreeMem: 45, now };

test('parallel: extra slot opens only with a long queue, free RAM and a warm first task', () => {
  assert.equal(allowExtraSlot({ ...base, slots: [] }), true);
  assert.equal(allowExtraSlot(base), true);
  assert.equal(allowExtraSlot({ ...base, queued: 5 }), false);
  assert.equal(allowExtraSlot({ ...base, memPct: 60 }), false); // 40% free < 45
  assert.equal(allowExtraSlot({ ...base, memPct: undefined }), false);
  assert.equal(allowExtraSlot({ ...base, slots: [{ startedAt: now - 10_000 }] }), false);
  assert.equal(allowExtraSlot({ ...base, slots: [warm, warm] }), true);
  assert.equal(allowExtraSlot({ ...base, slots: [warm, { startedAt: now - 5_000 }] }), false);
});

test('no new parallel task while a load-paused task is waiting', () => {
  assert.equal(allowExtraSlot({ ...base, slots: [{ ...warm, suspended: true }] }), false);
  assert.equal(allowExtraSlot({ ...base, slots: [{ ...warm, suspended: true, manualPaused: true }] }), true);
});

test('paused task resumes whenever new work could start', () => {
  assert.equal(calmEnoughToResume({ state: 'idle', sample: { cpu: 70 } }, 60), true);
  assert.equal(calmEnoughToResume({ state: 'busy', sample: { cpu: 55 } }, 60), true);
  assert.equal(calmEnoughToResume({ state: 'busy', sample: { cpu: 80 } }, 60), false);
  assert.equal(calmEnoughToResume({ state: 'busy' }, 60), false);
});

test('nextQueued: interrupted first, then priority, then age; grant and busy guards', () => {
  db.prepare('DELETE FROM tasks').run();
  db.prepare('DELETE FROM projects').run();
  const granted = db.prepare("INSERT INTO projects(name,path,granted) VALUES('g','/x/g',1)").run().lastInsertRowid;
  const locked = db.prepare("INSERT INTO projects(name,path,granted) VALUES('l','/x/l',0)").run().lastInsertRowid;
  const grantedSet = new Set([granted]);

  const lockedTask = createTask({ title: 'locked', prompt: 'x', priority: 0, projectId: locked });
  const fresh = createTask({ title: 'new', prompt: 'x', priority: 1, projectId: granted });
  const interrupted = createTask({ title: 'checkpointed', prompt: 'y', priority: 9, resumeSession: 'abc' });
  assert.equal(nextQueued(grantedSet).id, interrupted.id, 'resume beats priority');
  db.prepare("UPDATE tasks SET status='done' WHERE id=?").run(interrupted.id);
  assert.equal(nextQueued(grantedSet).id, fresh.id, 'ungranted project skipped');
  assert.equal(nextQueued(grantedSet, new Set([granted])), null, 'busy project skipped');
  db.prepare('UPDATE tasks SET forced=1 WHERE id=?').run(lockedTask.id);
  assert.equal(nextQueued(grantedSet).id, lockedTask.id, 'forced task bypasses the grant');
});

test('createTask requires a prompt', () => {
  assert.throws(() => createTask({ title: 't', prompt: '  ' }), /prompt/);
});
