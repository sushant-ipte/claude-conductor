import fs from 'node:fs';
import path from 'node:path';
import { LOG_DIR, ensureDirs } from './config.js';

ensureDirs();
const stream = fs.createWriteStream(path.join(LOG_DIR, 'conductor.log'), { flags: 'a' });
const quiet = process.env.CONDUCTOR_QUIET === '1';

function write(level, args) {
  const line = `[${new Date().toISOString()}] ${level} ${args
    .map((a) => (typeof a === 'string' ? a : JSON.stringify(a)))
    .join(' ')}`;
  stream.write(line + '\n');
  if (quiet) return;
  if (level === 'ERROR') console.error(line);
  else console.log(line);
}

export const log = {
  info: (...a) => write('INFO', a),
  warn: (...a) => write('WARN', a),
  error: (...a) => write('ERROR', a),
};
