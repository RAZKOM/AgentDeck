#!/usr/bin/env node
// Undo everything setup did: hooks, Agent Slot keys, the plugin, and ~/.agentdeck.
import fs from 'node:fs';
import path from 'node:path';

const lib = (name) => import(new URL(`../com.razkom.agentdeck.sdPlugin/lib/${name}`, import.meta.url));
const paths = await lib('paths.js');
const layout = await lib('layout.js');
const sdapp = await lib('sdapp.js');
const hooks = await lib('hooks-install.js');
const { AGENTS } = await lib('agents.js');

const say = (text = '') => process.stdout.write(`${text}\n`);
const keepData = process.argv.includes('--keep-data');

for (const [agent, result] of Object.entries(hooks.removeAllHooks())) {
  const { name } = AGENTS[agent];
  if (result.status === 'removed') say(`Removed ${name} ${result.detail}.`);
  else if (result.status === 'error') say(`Could not update the ${name} hook settings: ${result.detail}. Nothing was changed there.`);
}

const dataDir = paths.streamDeckDataDir();
if (fs.existsSync(dataDir)) {
  const wasRunning = sdapp.isRunning();
  const app = sdapp.appPath();
  if (wasRunning && !sdapp.stop()) {
    say('Could not close Stream Deck. Quit it and run uninstall again.');
    process.exit(1);
  }
  const removed = layout.removeSlots(layout.profilesDir(dataDir));
  say(`Removed ${removed.slots} Agent Slot key(s)${removed.pages ? ` and ${removed.pages} "Agents" page(s)` : ''}.`);
  fs.rmSync(path.join(dataDir, 'Plugins', paths.PLUGIN_DIRNAME), { recursive: true, force: true });
  say('Removed the plugin.');
  if (wasRunning && sdapp.start(app)) say('Restarted Stream Deck.');
}
if (!keepData) {
  fs.rmSync(paths.DATA_DIR, { recursive: true, force: true });
  say(`Removed ${paths.DATA_DIR}.`);
}
say('Agent Deck is uninstalled.');
