// Manual check: run the real plugin against a mock Stream Deck using this machine's
// actual Claude Code sessions (read-only: it does not install hooks or touch profiles).
//   node tools/live-preview.mjs [seconds] [--press <n>]
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { MockStreamDeck } from '../test/mock-streamdeck.mjs';

const seconds = Number(process.argv[2]) || 6;
const pressAt = process.argv.includes('--press') ? Number(process.argv[process.argv.indexOf('--press') + 1]) : null;
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-live-'));
const sd = new MockStreamDeck({ env: { AGENTDECK_HOME: home, AGENTDECK_DEBUG: '1' } });
sd.globalSettings = { manageHooks: false };
await sd.start();
await sd.launchPlugin();
const keys = ['K0', 'K1', 'K2', 'K3', 'K4', 'K5', 'K6', 'K7'];
keys.forEach((k, i) => sd.appear(k, i, 0));
const show = () => keys.map((k, i) => `  [${i}] ${sd.text(k) || '(empty)'}`).join('\n');
await new Promise((r) => setTimeout(r, 2500));
console.log(show());
if (pressAt !== null) {
  console.log(`pressing key ${pressAt}`);
  sd.press(keys[pressAt]);
}
await new Promise((r) => setTimeout(r, seconds * 1000));
console.log(show());
if (sd.alerts.length) console.log('alerts (focus failed) on:', sd.alerts);
console.log(fs.readFileSync(path.join(home, 'plugin.log'), 'utf8'));
await sd.stop();
process.exit(0);
