// Finding, stopping and starting the Stream Deck desktop app.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { IS_WIN, IS_MAC } from './paths.js';

const MAC_APP = '/Applications/Elgato Stream Deck.app';
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function quiet(file, args) {
  try {
    return execFileSync(file, args, { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return '';
  }
}

export function appPath() {
  if (IS_WIN) {
    const running = quiet('powershell.exe', ['-NoProfile', '-Command', '(Get-Process StreamDeck -ErrorAction SilentlyContinue | Select-Object -First 1).Path']).trim();
    if (running && fs.existsSync(running)) return running;
    for (const root of [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.ProgramW6432]) {
      const exe = root && path.join(root, 'Elgato', 'StreamDeck', 'StreamDeck.exe');
      if (exe && fs.existsSync(exe)) return exe;
    }
    return null;
  }
  if (IS_MAC) return fs.existsSync(MAC_APP) ? MAC_APP : null;
  return null;
}

/** The Node.js runtime Stream Deck ships for plugins (present even when the user has no Node installed). */
export function bundledNode(app = appPath()) {
  if (!app) return null;
  const dirs = IS_WIN ? [path.join(path.dirname(app), 'node')] : [path.join(app, 'Contents', 'Resources', 'node'), path.join(app, 'Contents', 'Helpers', 'node'), path.join(app, 'Contents', 'MacOS', 'node')];
  for (const dir of dirs) {
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    const found = names.filter((n) => /^node\d*(\.exe)?$/.test(n)).sort((a, b) => parseInt(b.replace(/\D/g, '') || '0', 10) - parseInt(a.replace(/\D/g, '') || '0', 10));
    // Plugins declaring Node 20 run on node20; prefer exactly that.
    const pick = found.find((n) => /^node20/.test(n)) || found[0];
    if (pick) return path.join(dir, pick);
  }
  return null;
}

export function isRunning() {
  if (IS_WIN) return /StreamDeck\.exe/i.test(quiet('tasklist', ['/FI', 'IMAGENAME eq StreamDeck.exe', '/FO', 'CSV', '/NH']));
  if (IS_MAC) return quiet('/usr/bin/pgrep', ['-x', 'Stream Deck']).trim() !== '';
  return false;
}

function waitUntilStopped(ms) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (!isRunning()) return true;
    sleep(250);
  }
  return !isRunning();
}

/** Ask the app to quit; force it only if it does not. @returns true once it is no longer running */
export function stop() {
  if (!isRunning()) return true;
  if (IS_WIN) {
    quiet('taskkill', ['/IM', 'StreamDeck.exe']);
    if (waitUntilStopped(4000)) return true;
    quiet('taskkill', ['/IM', 'StreamDeck.exe', '/F']);
    return waitUntilStopped(5000);
  }
  if (IS_MAC) {
    quiet('/usr/bin/osascript', ['-e', 'quit app "Elgato Stream Deck"']);
    if (waitUntilStopped(6000)) return true;
    quiet('/usr/bin/pkill', ['-x', 'Stream Deck']);
    return waitUntilStopped(5000);
  }
  return false;
}

export function start(app = appPath()) {
  if (!app) return false;
  if (IS_WIN) spawn(app, ['--runinbk'], { detached: true, stdio: 'ignore' }).unref();
  else if (IS_MAC) spawn('/usr/bin/open', ['-g', '-a', app], { detached: true, stdio: 'ignore' }).unref();
  else return false;
  return true;
}

/**
 * Does the Stream Deck app start when the user logs in? The plugin starts and
 * stops with the app, so this decides whether the buttons are there after a reboot.
 * @returns {boolean|null} null when it cannot be determined (macOS).
 */
export function startsAtLogin() {
  if (!IS_WIN) return null;
  const run = quiet('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run']);
  const entry = /^\s*(.+?)\s+REG_(?:EXPAND_)?SZ\s+.*StreamDeck\.exe/im.exec(run);
  if (!entry) return false;
  // Task Manager's "Startup apps" switch is stored separately: an odd first byte means disabled.
  const approved = quiet('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run', '/v', entry[1]]);
  const state = /REG_BINARY\s+([0-9A-Fa-f]{2})/.exec(approved);
  return !(state && parseInt(state[1], 16) % 2 === 1);
}
