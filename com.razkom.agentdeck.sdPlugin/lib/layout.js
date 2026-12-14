// Reads and edits Stream Deck profiles on disk so Agent Slot keys can be placed
// without the user dragging anything. The Stream Deck app must not be running
// while profiles are written: it keeps them in memory and would overwrite us.
//
// Profile layout (Stream Deck 6 and 7, "ProfilesV2"):
//   <PROFILE-UUID>.sdProfile/manifest.json      { Device, Name, Pages: { Current, Default, Pages: [uuid...] }, Version }
//   <PROFILE-UUID>.sdProfile/Profiles/<dir>/    one directory per page (and per folder)
//       manifest.json                           { Controllers: [{ Type: 'Keypad', Actions: { "col,row": {...} } }], Name, Icon }
// A page's directory name is its UUID in base32 (alphabet below) plus "Z".
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { streamDeckDataDir, SLOT_ACTION, DEVICES_FILE, readJson, writeFileAtomic, IS_WIN, IS_MAC } from './paths.js';

const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTVW';
const NAV_PREVIOUS = 'com.elgato.streamdeck.page.previous';
export const AGENTS_PAGE_NAME = 'Agents';
export const DEFAULT_MAX_SLOTS = 8;

export function pageDirName(uuid) {
  const bytes = Buffer.from(String(uuid).replace(/-/g, ''), 'hex');
  if (bytes.length !== 16) throw new Error(`not a UUID: ${uuid}`);
  let bits = '';
  for (const b of bytes) bits += b.toString(2).padStart(8, '0');
  while (bits.length % 5) bits += '0';
  let out = '';
  for (let i = 0; i < bits.length; i += 5) out += ALPHABET[parseInt(bits.slice(i, i + 5), 2)];
  return `${out}Z`;
}

// ---- device geometry --------------------------------------------------------------
// Elgato USB product ids -> key grid [columns, rows].
const BY_PRODUCT = {
  0x60: [5, 3], // Stream Deck (original)
  0x6d: [5, 3], // Stream Deck (original, v2)
  0x80: [5, 3], // Stream Deck MK.2
  0xa5: [5, 3], // Stream Deck MK.2 (scissor keys)
  0x63: [3, 2], // Stream Deck Mini
  0x90: [3, 2], // Stream Deck Mini (v2)
  0x6c: [8, 4], // Stream Deck XL
  0x8f: [8, 4], // Stream Deck XL (v2)
  0x84: [4, 2], // Stream Deck +
  0x9a: [4, 2], // Stream Deck Neo
  0xaa: [16, 2], // Stream Deck Studio
  0xb8: [3, 2], // Stream Deck Module 6
  0xb9: [5, 3], // Stream Deck Module 15
  0xba: [8, 4], // Stream Deck Module 32
};
const NO_DISPLAY_KEYS = new Set([0x86]); // Stream Deck Pedal
const BY_MODEL = [
  [/^20GAA/, [5, 3]],
  [/^20GBA/, [5, 3]],
  [/^20GAI/, [3, 2]],
  [/^20GAT/, [8, 4]],
  [/^20GBD/, [4, 2]],
  [/^20GBJ/, [4, 2]],
];

/** @returns {{columns:number, rows:number, source:string} | null} */
export function gridFor(device = {}, knownDevices = readJson(DEVICES_FILE, [])) {
  const usb = /\[(\d+)\/(\d+)\//.exec(device.UUID || '');
  if (usb && Number(usb[1]) === 0x0fd9) {
    const product = Number(usb[2]);
    if (NO_DISPLAY_KEYS.has(product)) return null;
    if (BY_PRODUCT[product]) return { columns: BY_PRODUCT[product][0], rows: BY_PRODUCT[product][1], source: 'usb id' };
  }
  for (const [pattern, grid] of BY_MODEL) {
    if (pattern.test(device.Model || '')) return { columns: grid[0], rows: grid[1], source: 'model' };
  }
  // Unknown hardware: if the plugin has seen exactly one deck, it must be this one.
  const seen = (Array.isArray(knownDevices) ? knownDevices : []).filter((d) => d.columns && d.rows);
  if (seen.length === 1) return { columns: seen[0].columns, rows: seen[0].rows, source: 'plugin' };
  return null;
}

// ---- reading ------------------------------------------------------------------------
export function profilesDir(dataDir = streamDeckDataDir()) {
  return path.join(dataDir, 'ProfilesV2');
}

const keypadOf = (pageManifest) => (pageManifest.Controllers || []).find((c) => c && c.Type === 'Keypad');

function readPage(profileDir, uuid) {
  const dir = path.join(profileDir, 'Profiles', pageDirName(uuid));
  const file = path.join(dir, 'manifest.json');
  const manifest = readJson(file);
  if (!manifest || !Array.isArray(manifest.Controllers)) return null;
  return { uuid, dir, file, manifest };
}

/** Every profile we understand, plus the ones we do not (so callers can say why they were skipped). */
export function readProfiles(dir = profilesDir()) {
  const profiles = [];
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return profiles;
  }
  for (const name of names) {
    if (!name.endsWith('.sdProfile')) continue;
    const profileDir = path.join(dir, name);
    const file = path.join(profileDir, 'manifest.json');
    const manifest = readJson(file);
    if (!manifest) continue;
    const profile = {
      id: name.replace(/\.sdProfile$/, '').toLowerCase(),
      dir: profileDir,
      file,
      manifest,
      name: manifest.Name || name,
      device: manifest.Device || {},
      mtime: fs.statSync(file).mtimeMs,
      pages: [],
      problem: null,
    };
    const list = manifest.Pages && Array.isArray(manifest.Pages.Pages) ? manifest.Pages.Pages : null;
    if (!list || !String(manifest.Version || '').startsWith('2')) {
      profile.problem = `unrecognised profile format (version ${manifest.Version ?? 'unknown'})`;
    } else {
      for (const uuid of list) {
        const page = readPage(profileDir, uuid);
        if (!page || !keypadOf(page.manifest)) {
          profile.problem = `could not read page ${uuid}`;
          break;
        }
        profile.pages.push(page);
      }
    }
    profiles.push(profile);
  }
  return profiles;
}

/** Which profile each deck is currently set to, as recorded by the Stream Deck app. Map<deviceUUID, profileId> */
export function activeProfiles() {
  const active = new Map();
  let text = '';
  try {
    if (IS_WIN) {
      const out = execFileSync('reg', ['query', 'HKCU\\Software\\Elgato Systems GmbH\\StreamDeck', '/v', 'Devices'], { encoding: 'utf8', windowsHide: true });
      const hex = /REG_BINARY\s+([0-9A-Fa-f]+)/.exec(out);
      // A Qt-serialised map of UTF-16 strings; dropping the zero bytes leaves searchable text.
      if (hex) text = Buffer.from(hex[1], 'hex').filter((b) => b !== 0).toString('latin1');
    } else if (IS_MAC) {
      text = execFileSync('/usr/bin/defaults', ['read', 'com.elgato.StreamDeck'], { encoding: 'utf8' });
    }
  } catch {
    return active;
  }
  const deviceIds = [...text.matchAll(/@\(\d+\)\[[^\]]*\]/g)];
  deviceIds.forEach((match, i) => {
    const end = i + 1 < deviceIds.length ? deviceIds[i + 1].index : text.length;
    const segment = text.slice(match.index, end);
    const preferred = /ESDProfilesPreferred[^0-9a-fA-F]{0,24}([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})/.exec(segment);
    if (preferred && !active.has(match[0])) active.set(match[0], preferred[1].toLowerCase());
  });
  return active;
}

const slotCount = (page) => Object.values(keypadOf(page.manifest).Actions || {}).filter((a) => a && a.UUID === SLOT_ACTION).length;

export function countSlots(profile) {
  return profile.pages.reduce((sum, page) => sum + slotCount(page), 0);
}

function emptyKeys(page, grid) {
  const actions = keypadOf(page.manifest).Actions || {};
  const free = [];
  for (let row = 0; row < grid.rows; row++) {
    for (let col = 0; col < grid.columns; col++) if (!actions[`${col},${row}`]) free.push(`${col},${row}`);
  }
  return free;
}

/** Does every existing key fit in the grid we think this deck has? Guards against a wrong size guess. */
function gridFits(profile, grid) {
  for (const page of profile.pages) {
    for (const key of Object.keys(keypadOf(page.manifest).Actions || {})) {
      const [col, row] = key.split(',').map(Number);
      if (!(col < grid.columns && row < grid.rows)) return false;
    }
  }
  return true;
}

// ---- planning -----------------------------------------------------------------------
/**
 * Decide what to change. Pure: touches nothing on disk.
 * @param opts.max         how many slots a profile should end up with (default 8, Infinity = every free key)
 * @param opts.profile     only this profile name
 * @param opts.allProfiles every profile of every deck instead of just the active one
 * @param opts.newPage     always put the slots on a dedicated new page
 * @param opts.grid        {columns, rows} override for unknown hardware
 * @returns [{profile, grid, page, add:[coords], newPage:boolean, existing:number, skip?:string}]
 */
export function planLayout(profiles, { max = DEFAULT_MAX_SLOTS, profile: onlyName, allProfiles = false, newPage = false, grid: gridOverride, active = new Map(), knownDevices } = {}) {
  const plans = [];
  const byDevice = new Map();
  for (const profile of profiles) {
    const id = profile.device.UUID || 'unknown';
    if (!byDevice.has(id)) byDevice.set(id, []);
    byDevice.get(id).push(profile);
  }
  for (const [deviceId, list] of byDevice) {
    let targets;
    if (onlyName) targets = list.filter((p) => p.name.toLowerCase() === onlyName.toLowerCase());
    else if (allProfiles) targets = list;
    else {
      const preferred = list.find((p) => p.id === active.get(deviceId));
      targets = [preferred || [...list].sort((a, b) => b.mtime - a.mtime)[0]];
    }
    for (const profile of targets) {
      const plan = { profile, grid: null, page: null, add: [], newPage: false, existing: 0 };
      plans.push(plan);
      if (profile.problem) {
        plan.skip = profile.problem;
        continue;
      }
      if (!profile.pages.length) {
        plan.skip = 'profile has no pages';
        continue;
      }
      const grid = gridOverride || gridFor(profile.device, knownDevices);
      if (!grid) {
        plan.skip = `unknown key layout for device model "${profile.device.Model || '?'}" (pass --grid COLSxROWS, or drag the Agent Slot action onto keys yourself)`;
        continue;
      }
      if (!gridFits(profile, grid)) {
        plan.skip = `existing keys do not fit a ${grid.columns}x${grid.rows} grid; not touching this profile`;
        continue;
      }
      plan.grid = grid;
      plan.existing = countSlots(profile);
      const keys = grid.columns * grid.rows;
      const want = Math.min(max, keys);
      const need = want - plan.existing;
      if (need <= 0) continue;
      const current = profile.pages.find((p) => p.uuid === profile.manifest.Pages.Current) || profile.pages[0];
      const free = emptyKeys(current, grid);
      if (!newPage && free.length) {
        plan.page = current;
        plan.add = free.slice(0, need);
      } else if (plan.existing === 0 || newPage) {
        // No room on the page in use (or a dedicated page was asked for).
        if (profile.pages.some((p) => p.manifest.Name === AGENTS_PAGE_NAME && slotCount(p) > 0)) continue;
        plan.newPage = true;
        const all = [];
        for (let row = 0; row < grid.rows; row++) for (let col = 0; col < grid.columns; col++) all.push(`${col},${row}`);
        plan.navKey = keys > 1 ? all.pop() : null; // bottom-right: "previous page"
        plan.add = all.slice(0, Math.min(need, all.length));
      }
    }
  }
  return plans;
}

// ---- writing ------------------------------------------------------------------------
function slotAction() {
  return { ActionID: crypto.randomUUID(), LinkedTitle: true, Name: 'Agent Slot', Settings: {}, State: 0, States: [{}], UUID: SLOT_ACTION };
}

function writeJson(file, value) {
  writeFileAtomic(file, JSON.stringify(value));
}

/** Apply one plan from planLayout(). @returns number of slots added */
export function applyPlan(plan) {
  if (plan.skip || !plan.add.length) return 0;
  const { profile } = plan;
  if (plan.newPage) {
    const uuid = crypto.randomUUID();
    const dir = path.join(profile.dir, 'Profiles', pageDirName(uuid));
    const actions = {};
    for (const key of plan.add) actions[key] = slotAction();
    if (plan.navKey) {
      actions[plan.navKey] = { ActionID: crypto.randomUUID(), LinkedTitle: true, Name: 'Previous Page', Settings: {}, State: 0, States: [{}], UUID: NAV_PREVIOUS };
    }
    // Mirror the controller list of an existing page (decks with dials have more than a keypad).
    const template = profile.pages[0].manifest.Controllers;
    const controllers = template.map((c) => (c.Type === 'Keypad' ? { Actions: actions, Type: 'Keypad' } : { Actions: null, Type: c.Type }));
    fs.mkdirSync(path.join(dir, 'Images'), { recursive: true });
    writeJson(path.join(dir, 'manifest.json'), { Controllers: controllers, Icon: '', Name: AGENTS_PAGE_NAME });
    profile.manifest.Pages.Pages.push(uuid);
    profile.manifest.Pages.Current = uuid; // show it, since the page that was showing is full
    writeJson(profile.file, profile.manifest);
    return plan.add.length;
  }
  const keypad = keypadOf(plan.page.manifest);
  if (!keypad.Actions) keypad.Actions = {};
  let added = 0;
  for (const key of plan.add) {
    if (keypad.Actions[key]) continue;
    keypad.Actions[key] = slotAction();
    added++;
  }
  writeJson(plan.page.file, plan.page.manifest);
  return added;
}

/** Remove every Agent Slot (and pages we created that hold nothing else). @returns {slots, pages} */
export function removeSlots(dir = profilesDir()) {
  let slots = 0;
  let pages = 0;
  for (const profile of readProfiles(dir)) {
    // Folders are stored next to pages, so sweep every manifest under Profiles/.
    let entries = [];
    try {
      entries = fs.readdirSync(path.join(profile.dir, 'Profiles'));
    } catch {}
    for (const entry of entries) {
      const file = path.join(profile.dir, 'Profiles', entry, 'manifest.json');
      const manifest = readJson(file);
      const keypad = manifest && keypadOf(manifest);
      if (!keypad || !keypad.Actions) continue;
      let removed = 0;
      for (const key of Object.keys(keypad.Actions)) {
        if (keypad.Actions[key] && keypad.Actions[key].UUID === SLOT_ACTION) {
          delete keypad.Actions[key];
          removed++;
        }
      }
      if (!removed) continue;
      slots += removed;
      const rest = Object.values(keypad.Actions);
      const ours = manifest.Name === AGENTS_PAGE_NAME && rest.every((a) => a.UUID === NAV_PREVIOUS);
      const list = profile.manifest.Pages && profile.manifest.Pages.Pages;
      const uuid = Array.isArray(list) ? list.find((u) => pageDirName(u) === entry) : null;
      if (ours && uuid && list.length > 1) {
        list.splice(list.indexOf(uuid), 1);
        if (profile.manifest.Pages.Current === uuid) profile.manifest.Pages.Current = list[0];
        writeJson(profile.file, profile.manifest);
        fs.rmSync(path.join(profile.dir, 'Profiles', entry), { recursive: true, force: true });
        pages++;
      } else {
        if (!rest.length) keypad.Actions = null;
        writeJson(file, manifest);
      }
    }
  }
  return { slots, pages };
}

/** Copy the profiles somewhere safe before editing them. @returns backup directory */
export function backupProfiles(targetRoot, dir = profilesDir()) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const target = path.join(targetRoot, `ProfilesV2-${stamp}`);
  fs.cpSync(dir, target, { recursive: true });
  return target;
}
