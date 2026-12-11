import './_setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db, pruneOldData, setSetting } from '../src/db.js';

test('pruneOldData: drops old finished rows, keeps recent and active ones', () => {
  setSetting('retention_days', 14);
  const OLD = "datetime('now','-30 days')";
  const NEW = "datetime('now','-2 days')";

  db.prepare(`INSERT INTO tasks(title,prompt,status,finished_at,created_at) VALUES('old-done','p','done',${OLD},${OLD})`).run();
  const oldId = db.prepare('SELECT last_insert_rowid() id').get().id;
  db.prepare(`INSERT INTO task_events(task_id,kind,text,ts) VALUES(?,?,?,${OLD})`).run(oldId, 'system', 'e');
  db.prepare(`INSERT INTO tasks(title,prompt,status,created_at) VALUES('old-queued','p','queued',${OLD})`).run();
  db.prepare(`INSERT INTO tasks(title,prompt,status,created_at) VALUES('old-blocked','p','blocked',${OLD})`).run();
  db.prepare(`INSERT INTO tasks(title,prompt,status,finished_at,created_at) VALUES('recent-done','p','done',${NEW},${NEW})`).run();
  db.prepare(`INSERT INTO alerts(level,message,active,created_at) VALUES('warn','a',0,${OLD})`).run();
  db.prepare(`INSERT INTO alerts(level,message,active,created_at) VALUES('warn','still active',1,${OLD})`).run();

  const res = pruneOldData();
  assert.deepEqual(res, { tasks: 1, alerts: 1 });
  const titles = db.prepare('SELECT title FROM tasks').all().map((r) => r.title).sort();
  assert.deepEqual(titles, ['old-blocked', 'old-queued', 'recent-done']);
  assert.equal(db.prepare('SELECT count(*) c FROM task_events').get().c, 0, 'events cascade with their task');
  assert.equal(db.prepare('SELECT count(*) c FROM alerts').get().c, 1, 'active alert kept');
});
