// Import this FIRST in every test file. It points conductor at a throwaway data
// dir BEFORE config.js/db.js are evaluated, so tests never touch real data.
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'conductor-test-'));
process.env.CONDUCTOR_HOME = home;
process.env.CONDUCTOR_CONFIG = path.join(home, 'config.json'); // absent unless a test writes it
process.env.CONDUCTOR_ROOTS = path.join(home, 'roots');
process.env.CONDUCTOR_WORKSPACE = path.join(home, 'workspace');
process.env.CONDUCTOR_QUIET = '1';
fs.mkdirSync(process.env.CONDUCTOR_ROOTS, { recursive: true });

export const HOME = home;
export const cleanup = () => { try { fs.rmSync(home, { recursive: true, force: true }); } catch {} };
