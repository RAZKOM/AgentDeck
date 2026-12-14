// Shared locations. Everything the plugin writes outside the Stream Deck app lives in ~/.agentdeck.
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

export const PLUGIN_UUID = 'com.razkom.agentdeck';
export const PLUGIN_DIRNAME = `${PLUGIN_UUID}.sdPlugin`;
export const SLOT_ACTION = `${PLUGIN_UUID}.slot`;

export const HOME = os.homedir();
export const DATA_DIR = process.env.AGENTDECK_HOME || path.join(HOME, '.agentdeck');
export const RUNTIME_FILE = path.join(DATA_DIR, 'runtime.json');
export const DEVICES_FILE = path.join(DATA_DIR, 'devices.json');
export const LOG_FILE = path.join(DATA_DIR, 'plugin.log');

export const IS_WIN = process.platform === 'win32';
export const IS_MAC = process.platform === 'darwin';

/** Where the Stream Deck app keeps plugins and profiles for the current user. */
export function streamDeckDataDir() {
  if (process.env.AGENTDECK_SD_DATA) return process.env.AGENTDECK_SD_DATA;
  if (IS_WIN) return path.join(process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming'), 'Elgato', 'StreamDeck');
  if (IS_MAC) return path.join(HOME, 'Library', 'Application Support', 'com.elgato.StreamDeck');
  return path.join(HOME, '.config', 'Elgato', 'StreamDeck');
}

export function claudeDir() {
  return process.env.CLAUDE_CONFIG_DIR || path.join(HOME, '.claude');
}

export function ensureDataDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  return DATA_DIR;
}

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

/** Write via a temp file + rename so readers never see a half-written file. */
export function writeFileAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}
