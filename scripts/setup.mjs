#!/usr/bin/env node
// One-shot installer: puts the plugin into Stream Deck, places Agent Slot keys on
// free keys (or on a new page when a deck is full), and wires up the coding
// agents that are set up for this user (Claude Code, Codex, Copilot CLI, Gemini CLI).
// Safe to run again at any time; it only adds what is missing.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SOURCE = path.join(ROOT, 'com.razkom.agentdeck.sdPlugin');
const lib = (name) => import(new URL(`../com.razkom.agentdeck.sdPlugin/lib/${name}`, import.meta.url));
const paths = await lib('paths.js');
const layout = await lib('layout.js');
const sdapp = await lib('sdapp.js');
const hooks = await lib('hooks-install.js');
const { AGENTS } = await lib('agents.js');

const HELP = `Agent Deck setup

  setup [options]

  --dry-run          show what would change, change nothing
  --max <n|all>      Agent Slot keys per profile (default ${layout.DEFAULT_MAX_SLOTS}); "all" fills every free key
  --profile <name>   set up this profile instead of the one each deck is showing
  --all-profiles     set up every profile
  --new-page         put the slots on a new dedicated page even if there are free keys
  --grid <CxR>       key grid for hardware this script does not know, e.g. 5x3
  --no-layout        install the plugin and hooks only; place keys yourself
  --no-hooks         do not touch any agent's hook settings
  --no-restart       never quit Stream Deck (keys can only be placed while it is closed)
  --dev              link the plugin folder instead of copying it (for working on the plugin)
  -h, --help
`;

function parseArgs(argv) {
  const opts = { max: layout.DEFAULT_MAX_SLOTS, layout: true, hooks: true, restart: true };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      if (i + 1 >= argv.length) throw new Error(`${arg} needs a value`);
      return argv[++i];
    };
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--max') {
      const v = value();
      opts.max = v === 'all' ? Infinity : Number(v);
      if (!(opts.max > 0)) throw new Error('--max needs a positive number or "all"');
    } else if (arg === '--profile') opts.profile = value();
    else if (arg === '--all-profiles') opts.allProfiles = true;
    else if (arg === '--new-page') opts.newPage = true;
    else if (arg === '--grid') {
      const m = /^(\d+)x(\d+)$/i.exec(value());
      if (!m) throw new Error('--grid looks like 5x3');
      opts.grid = { columns: Number(m[1]), rows: Number(m[2]) };
    } else if (arg === '--no-layout') opts.layout = false;
    else if (arg === '--no-hooks') opts.hooks = false;
    else if (arg === '--no-restart') opts.restart = false;
    else if (arg === '--dev') opts.dev = true;
    else if (arg === '-h' || arg === '--help') opts.help = true;
    else throw new Error(`unknown option ${arg}`);
  }
  return opts;
}

const say = (text = '') => process.stdout.write(`${text}\n`);
const step = (text) => say(`  - ${text}`);

function describe(plan) {
  const where = `"${plan.profile.name}"`;
  if (plan.skip) return `${where}: skipped, ${plan.skip}`;
  const size = `${plan.grid.columns}x${plan.grid.rows}`;
  if (!plan.add.length) {
    return plan.existing ? `${where} (${size}): already has ${plan.existing} Agent Slot key(s), nothing to add` : `${where} (${size}): nothing to add`;
  }
  if (plan.newPage) return `${where} (${size}): no free keys on the current page, so a new "Agents" page gets ${plan.add.length} Agent Slot keys`;
  return `${where} (${size}): ${plan.add.length} free key(s) on the current page become Agent Slots (${plan.add.join(' ')})`;
}

function installPlugin(target, dev) {
  fs.rmSync(target, { recursive: true, force: true });
  if (dev) fs.symlinkSync(SOURCE, target, 'junction');
  else fs.cpSync(SOURCE, target, { recursive: true });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) return void say(HELP);

  const dataDir = paths.streamDeckDataDir();
  const app = sdapp.appPath();
  if (!fs.existsSync(dataDir)) {
    say('Stream Deck does not appear to be installed for this user.');
    say(`(looked for ${dataDir})`);
    say('Install it from https://www.elgato.com/downloads, open it once, then run setup again.');
    process.exitCode = 1;
    return;
  }
  const pluginsDir = path.join(dataDir, 'Plugins');
  const target = path.join(pluginsDir, paths.PLUGIN_DIRNAME);
  const profiles = layout.readProfiles(layout.profilesDir(dataDir));
  const plans = opts.layout
    ? layout.planLayout(profiles, { max: opts.max, profile: opts.profile, allProfiles: opts.allProfiles, newPage: opts.newPage, grid: opts.grid, active: layout.activeProfiles() })
    : [];
  const layoutChanges = plans.some((p) => !p.skip && p.add.length);
  const running = sdapp.isRunning();

  say(opts.dryRun ? 'Agent Deck setup (dry run, nothing will be changed)' : 'Agent Deck setup');
  say();
  say('Plugin');
  step(`${opts.dev ? 'link' : 'copy'} to ${target}`);
  if (opts.layout) {
    say('Keys');
    if (!plans.length) step(opts.profile ? `no profile named "${opts.profile}"` : 'no Stream Deck profiles found (connect a deck and open Stream Deck once)');
    for (const plan of plans) step(describe(plan));
  }
  say('Agents');
  const hookScript = path.join(target, 'bin', 'hook.js');
  const nodePath = sdapp.bundledNode(app) || process.execPath;
  for (const agent of hooks.AGENT_IDS) {
    const { name } = AGENTS[agent];
    const where = hooks.hookTarget(agent);
    if (!opts.hooks) step(`${name}: left alone (--no-hooks)`);
    else if (!where.present) step(`${name}: not set up for this user (no ${where.dir}); the plugin adds its hooks once it is`);
    else step(`${name}: add hooks to ${where.file}`);
  }
  say('Stream Deck app');
  if (!running) step('not running; it will be started');
  else if (opts.restart) step('will be closed and reopened (takes a few seconds)');
  else step('left running (--no-restart): new keys cannot be placed until it is restarted');
  say();
  if (opts.dryRun) return;

  let stopped = !running;
  if (running && opts.restart) {
    stopped = sdapp.stop();
    if (!stopped) {
      say('Could not close Stream Deck. Quit it from its tray/menu bar icon and run setup again.');
      process.exitCode = 1;
      return;
    }
  }

  if (stopped) {
    fs.mkdirSync(pluginsDir, { recursive: true });
    installPlugin(target, opts.dev);
    say('Installed the plugin.');
    if (layoutChanges) {
      const backup = layout.backupProfiles(path.join(paths.ensureDataDir(), 'backups'), layout.profilesDir(dataDir));
      let added = 0;
      for (const plan of plans) added += layout.applyPlan(plan);
      say(`Placed ${added} Agent Slot key(s). Your previous profiles are saved in ${backup}`);
      const needsNav = plans.find((p) => p.newPage && p.profile.pages.length === 1);
      if (needsNav) {
        say('Note: the new "Agents" page is showing now. Its bottom-right key goes back to your first page.');
        say('      To return to it from the deck, add a "Next Page" key to your first page (or swipe, on decks that support it).');
      }
    }
  } else {
    try {
      fs.mkdirSync(pluginsDir, { recursive: true });
      installPlugin(target, opts.dev);
      say('Copied the plugin. It loads the next time Stream Deck starts.');
    } catch (err) {
      say(`Could not replace the plugin while Stream Deck is running (${err.code || err.message}).`);
    }
    if (layoutChanges) say('Keys were not placed. Quit Stream Deck and run setup again, or drag "Agent Slot" onto keys yourself.');
  }

  const reminders = [];
  if (opts.hooks) {
    for (const [agent, result] of Object.entries(hooks.installAllHooks({ nodePath, hookScript }))) {
      const { name, approve, note } = AGENTS[agent];
      if (result.status === 'installed') say(`Added ${name} hooks (${result.detail}).`);
      else if (result.status === 'unchanged') say(`${name} hooks were already in place.`);
      else if (result.status === 'error') say(`Could not update the ${name} hook settings: ${result.detail}. Nothing was changed there.`);
      if (result.status === 'installed' && approve) reminders.push(`${name}: ${approve}`);
      if ((result.status === 'installed' || result.status === 'unchanged') && note) reminders.push(`${name}: ${note}`);
    }
  }

  if (stopped && opts.restart) {
    if (sdapp.start(app)) say('Started Stream Deck.');
    else say('Start Stream Deck to finish.');
  }
  if (sdapp.startsAtLogin() === false) {
    say('Note: Stream Deck is not set to start when you log in, so the buttons will be missing after a reboot');
    say('      until you open it. Turn that on in Stream Deck\'s preferences, or under Startup apps in Task Manager.');
  }
  if (reminders.length) {
    say();
    say('Before the new hooks report anything:');
    for (const text of reminders) step(text);
  }
  say();
  say('Done. Start a coding agent session and it shows up on your deck.');
}

main().catch((err) => {
  process.stderr.write(`setup failed: ${err.message}\n`);
  process.exit(1);
});
