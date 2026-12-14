// Tiny file logger (the plugin has no console the user can see).
import fs from 'node:fs';
import { LOG_FILE, ensureDataDir } from './paths.js';

const MAX_BYTES = 512 * 1024;
let ready = false;

function open() {
  if (ready) return;
  ensureDataDir();
  try {
    if (fs.statSync(LOG_FILE).size > MAX_BYTES) fs.renameSync(LOG_FILE, `${LOG_FILE}.1`);
  } catch {}
  ready = true;
}

export function log(...parts) {
  const line = `${new Date().toISOString()} ${parts
    .map((p) => (typeof p === 'string' ? p : p instanceof Error ? p.stack || p.message : JSON.stringify(p)))
    .join(' ')}\n`;
  if (process.env.AGENTDECK_LOG_STDERR) process.stderr.write(line);
  try {
    open();
    fs.appendFileSync(LOG_FILE, line);
  } catch {}
}

export const debug = (...parts) => {
  if (process.env.AGENTDECK_DEBUG) log('[debug]', ...parts);
};
