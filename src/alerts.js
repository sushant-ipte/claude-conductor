import { db } from './db.js';
import { emit } from './events.js';

export function raiseAlert(level, message) {
  // De-dupe identical active alerts.
  const existing = db.prepare('SELECT id FROM alerts WHERE active=1 AND message=?').get(message);
  if (existing) return existing.id;
  const info = db.prepare('INSERT INTO alerts(level, message) VALUES(?,?)').run(level, message);
  emit('alert', { level, message });
  return info.lastInsertRowid;
}

export function listAlerts(activeOnly = true) {
  return activeOnly
    ? db.prepare('SELECT * FROM alerts WHERE active=1 ORDER BY id DESC').all()
    : db.prepare('SELECT * FROM alerts ORDER BY id DESC LIMIT 100').all();
}

export function clearAlert(id) {
  db.prepare('UPDATE alerts SET active=0 WHERE id=?').run(id);
  emit('alert');
}

export function clearAlerts(level) {
  if (level) db.prepare('UPDATE alerts SET active=0 WHERE level=?').run(level);
  else db.prepare('UPDATE alerts SET active=0 WHERE active=1').run();
  emit('alert');
}
