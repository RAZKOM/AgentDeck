// Profile editing, against synthetic profiles in a temp directory.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pageDirName, readProfiles, planLayout, applyPlan, removeSlots, countSlots, gridFor } from '../com.razkom.agentdeck.sdPlugin/lib/layout.js';

const SLOT = 'com.razkom.agentdeck.slot';
const XL = { Model: '20GAT9902', UUID: '@(1)[4057/143/SERIAL]' };
const MK2 = { Model: '20GBA9901', UUID: '@(1)[4057/128/SERIAL2]' };
const key = (uuid = 'com.elgato.streamdeck.system.hotkey') => ({ ActionID: 'x', LinkedTitle: true, Name: 'Hotkey', Settings: {}, State: 0, States: [{}], UUID: uuid });

function makeProfile(root, id, device, pages, name = 'Default Profile') {
  const dir = path.join(root, `${id}.sdProfile`);
  const uuids = pages.map((_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
  for (const [i, actions] of pages.entries()) {
    const pageDir = path.join(dir, 'Profiles', pageDirName(uuids[i]));
    fs.mkdirSync(pageDir, { recursive: true });
    fs.writeFileSync(path.join(pageDir, 'manifest.json'), JSON.stringify({ Controllers: [{ Actions: actions, Type: 'Keypad' }], Icon: '', Name: '' }));
  }
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ Device: device, Name: name, Pages: { Current: uuids[0], Default: 'ffffffff-0000-4000-8000-000000000000', Pages: uuids }, Version: '2.0' }));
  return dir;
}
const full = (cols, rows) => Object.fromEntries(Array.from({ length: cols * rows }, (_, i) => [`${i % cols},${Math.floor(i / cols)}`, key()]));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-layout-'));
const snapshot = (root) => {
  const out = {};
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else out[path.relative(root, p)] = JSON.parse(fs.readFileSync(p, 'utf8'));
    }
  };
  walk(root);
  return out;
};

test('page directory names match what Stream Deck 7 writes', () => {
  // Pairs observed in a real ProfilesV2 folder.
  assert.equal(pageDirName('a94b5c98-bb03-4e83-80eb-1f2975fc5f59'), 'L55LP65R0D78707B3SKNBW2WB4Z');
  assert.equal(pageDirName('7783469b-b09e-4a3b-b0cf-113f1e31d827'), 'EV1KD6TGJP53NC6F24WHSCEO4SZ');
  assert.equal(pageDirName('fe3b063a-1c65-4ff0-b446-ff187a95cd53'), 'WOTGCEGSCL7W1D26WSC7L5EDACZ');
});

test('knows common decks and refuses to guess unknown ones', () => {
  assert.deepEqual({ ...gridFor(XL, []) , source: undefined }, { columns: 8, rows: 4, source: undefined });
  assert.equal(gridFor(MK2, []).columns, 5);
  assert.equal(gridFor({ Model: '20GBF9901', UUID: '@(1)[4057/134/P]' }, []), null, 'pedal has no display keys');
  assert.equal(gridFor({ Model: 'NEW', UUID: '@(1)[4057/999/X]' }, []), null);
  assert.equal(gridFor({ Model: 'NEW', UUID: '@(1)[4057/999/X]' }, [{ columns: 9, rows: 4 }]).columns, 9, 'falls back to what the plugin saw');
});

test('fills free keys in reading order, up to the limit, and is idempotent', () => {
  const root = tmp();
  makeProfile(root, 'AAAA', XL, [{ '0,0': key(), '2,0': key(), '7,3': key() }]);
  let plans = planLayout(readProfiles(root), { max: 4 });
  assert.equal(plans.length, 1);
  assert.deepEqual(plans[0].add, ['1,0', '3,0', '4,0', '5,0']);
  assert.equal(plans[0].newPage, false);
  assert.equal(applyPlan(plans[0]), 4);

  const profile = readProfiles(root)[0];
  assert.equal(countSlots(profile), 4);
  const actions = profile.pages[0].manifest.Controllers[0].Actions;
  assert.equal(actions['0,0'].UUID, 'com.elgato.streamdeck.system.hotkey', 'existing keys untouched');
  assert.equal(actions['1,0'].UUID, SLOT);
  assert.match(actions['1,0'].ActionID, /^[0-9a-f-]{36}$/);

  plans = planLayout(readProfiles(root), { max: 4 });
  assert.deepEqual(plans[0].add, [], 'second run adds nothing');
  plans = planLayout(readProfiles(root), { max: 6 });
  assert.deepEqual(plans[0].add, ['6,0', '7,0'], 'raising the limit tops up');
});

test('a page with no keypad actions at all (Actions: null) works', () => {
  const root = tmp();
  makeProfile(root, 'AAAA', MK2, [null]);
  const plans = planLayout(readProfiles(root), { max: Infinity });
  assert.equal(plans[0].add.length, 15);
  applyPlan(plans[0]);
  assert.equal(countSlots(readProfiles(root)[0]), 15);
});

test('a full deck gets a new page, with a way back', () => {
  const root = tmp();
  makeProfile(root, 'AAAA', MK2, [full(5, 3)]);
  const before = snapshot(root);
  const plans = planLayout(readProfiles(root));
  assert.equal(plans[0].newPage, true);
  assert.equal(plans[0].add.length, 8);
  assert.equal(plans[0].navKey, '4,2');
  applyPlan(plans[0]);

  const profile = readProfiles(root)[0];
  assert.equal(profile.problem, null);
  assert.equal(profile.pages.length, 2);
  assert.equal(profile.manifest.Pages.Current, profile.pages[1].uuid, 'new page is the one showing');
  assert.equal(profile.pages[1].manifest.Name, 'Agents');
  assert.equal(profile.pages[1].manifest.Controllers[0].Actions['4,2'].UUID, 'com.elgato.streamdeck.page.previous');
  assert.equal(countSlots(profile), 8);
  assert.deepEqual(planLayout(readProfiles(root))[0].add, [], 'does not add a second Agents page');

  assert.deepEqual(removeSlots(root), { slots: 8, pages: 1 });
  assert.deepEqual(snapshot(root), before, 'uninstall restores the profile exactly');
});

test('uninstall removes slots from regular pages and leaves everything else', () => {
  const root = tmp();
  makeProfile(root, 'AAAA', XL, [{ '0,0': key() }, null]);
  const before = snapshot(root);
  for (const plan of planLayout(readProfiles(root))) applyPlan(plan);
  assert.equal(countSlots(readProfiles(root)[0]), 8);
  assert.deepEqual(removeSlots(root), { slots: 8, pages: 0 });
  assert.deepEqual(snapshot(root), before);
});

test('targets the active profile of each deck, or the named / all profiles', () => {
  const root = tmp();
  makeProfile(root, 'AAAA', XL, [null], 'Default Profile');
  makeProfile(root, 'BBBB', XL, [null], 'Streaming');
  makeProfile(root, 'CCCC', MK2, [null], 'Other deck');
  const profiles = readProfiles(root);
  const active = new Map([[XL.UUID, 'bbbb']]);
  assert.deepEqual(planLayout(profiles, { active }).map((p) => p.profile.name).sort(), ['Other deck', 'Streaming']);
  assert.deepEqual(planLayout(profiles, { profile: 'default profile' }).map((p) => p.profile.name), ['Default Profile']);
  assert.equal(planLayout(profiles, { allProfiles: true }).length, 3);
});

test('never edits a profile it does not understand', () => {
  const root = tmp();
  makeProfile(root, 'AAAA', XL, [null]);
  const file = path.join(root, 'AAAA.sdProfile', 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...manifest, Version: '3.0' }));
  assert.match(planLayout(readProfiles(root))[0].skip, /unrecognised profile format/);

  const root2 = tmp();
  makeProfile(root2, 'AAAA', MK2, [{ '7,3': key() }]); // a key outside a 5x3 grid: our size guess must be wrong
  const plan = planLayout(readProfiles(root2))[0];
  assert.match(plan.skip, /do not fit/);
  assert.equal(applyPlan(plan), 0);
});
