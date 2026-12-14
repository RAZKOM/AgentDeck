// Installing, re-installing and removing each agent's hooks, against throwaway
// config folders (never the user's own).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-install-'));
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude');
process.env.CODEX_HOME = path.join(tmp, 'codex');
process.env.COPILOT_HOME = path.join(tmp, 'copilot');
process.env.GEMINI_CLI_HOME = path.join(tmp, 'gemini-home');
const GEMINI_DIR = path.join(process.env.GEMINI_CLI_HOME, '.gemini');

const { installHooks, removeHooks, hooksInstalled, hookTarget, installAllHooks, AGENT_IDS } = await import('../com.razkom.agentdeck.sdPlugin/lib/hooks-install.js');
const { AGENTS } = await import('../com.razkom.agentdeck.sdPlugin/lib/agents.js');

const OPTIONS = { nodePath: 'C:\\Program Files\\Elgato\\StreamDeck\\node\\node20.exe', hookScript: 'C:\\Users\\me\\AppData\\Roaming\\Elgato\\StreamDeck\\Plugins\\com.razkom.agentdeck.sdPlugin\\bin\\hook.js' };
const MOVED = { ...OPTIONS, nodePath: 'C:\\Elgato\\node22\\node.exe' };

/** For each agent: the folder, the file, and a user's own content in it with a hook of theirs. */
const CASES = {
  claude: { dir: process.env.CLAUDE_CONFIG_DIR, file: 'settings.json', user: { model: 'x', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo mine' }] }] } } },
  codex: { dir: process.env.CODEX_HOME, file: 'hooks.json', user: { description: 'mine', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo mine', timeout: 5 }] }] } } },
  copilot: { dir: process.env.COPILOT_HOME, file: path.join('hooks', 'agentdeck.json'), user: null, theirs: path.join('hooks', 'mine.json') },
  gemini: { dir: GEMINI_DIR, file: 'settings.json', user: { theme: 'x', hooksConfig: { disabled: ['other'] }, hooks: { AfterAgent: [{ hooks: [{ name: 'mine', type: 'command', command: 'echo mine' }] }] } } },
};

const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const ours = (h) => /agentdeck[^"']*hook\.js/i.test([h.command, h.exec, ...(h.args || [])].join(' '));
const handlers = (list, agent) => (AGENTS[agent].layout === 'flat' ? list : list.flatMap((g) => g.hooks));
const ourHandlers = (data, agent) =>
  Object.fromEntries(Object.entries(data.hooks || {}).map(([event, list]) => [event, handlers(list, agent).filter(ours)]).filter(([, l]) => l.length));

test('covers every agent', () => {
  assert.deepEqual(Object.keys(CASES).sort(), [...AGENT_IDS].sort());
});

test('an agent that is not set up is left alone', () => {
  for (const agent of AGENT_IDS) {
    const result = installHooks(agent, OPTIONS);
    assert.equal(result.status, 'skipped', agent);
    assert.equal(fs.existsSync(CASES[agent].dir), false, `${agent}: no folder created`);
    assert.equal(hookTarget(agent).present, false);
  }
  assert.deepEqual(Object.values(installAllHooks(OPTIONS)).map((r) => r.status), AGENT_IDS.map(() => 'skipped'));
});

for (const [agent, c] of Object.entries(CASES)) {
  test(`${agent}: install, re-install, uninstall`, () => {
    fs.mkdirSync(c.dir, { recursive: true });
    const file = path.join(c.dir, c.file);
    if (c.user) fs.writeFileSync(file, `${JSON.stringify(c.user, null, 2)}\n`);
    if (c.theirs) {
      fs.mkdirSync(path.dirname(path.join(c.dir, c.theirs)), { recursive: true });
      fs.writeFileSync(path.join(c.dir, c.theirs), '{"version":1,"hooks":{"agentStop":[{"bash":"echo mine"}]}}');
    }
    const spec = AGENTS[agent];

    // Install.
    assert.equal(installHooks(agent, OPTIONS).status, 'installed');
    assert.ok(hooksInstalled(agent));
    let data = read(file);
    assert.deepEqual(Object.keys(ourHandlers(data, agent)).sort(), [...spec.events].sort(), 'one entry per hooked event');
    for (const list of Object.values(ourHandlers(data, agent))) assert.equal(list.length, 1);
    if (c.user) {
      for (const [k, v] of Object.entries(c.user)) if (k !== 'hooks') assert.deepEqual(data[k], v, `${k} kept`);
      const event = Object.keys(c.user.hooks)[0];
      assert.equal(handlers(data.hooks[event], agent)[0].command, 'echo mine', "the user's hook is kept, in front");
      assert.equal(fs.readFileSync(`${file}.agentdeck-backup`, 'utf8'), `${JSON.stringify(c.user, null, 2)}\n`, 'original backed up');
    } else assert.equal(fs.existsSync(`${file}.agentdeck-backup`), false, 'nothing of the user to back up');
    if (c.theirs) assert.match(fs.readFileSync(path.join(c.dir, c.theirs), 'utf8'), /echo mine/, 'their own hook file untouched');

    // Re-install: nothing to do.
    const before = fs.readFileSync(file, 'utf8');
    assert.equal(installHooks(agent, OPTIONS).status, 'unchanged');
    assert.equal(fs.readFileSync(file, 'utf8'), before);

    // The user adds a hook after ours; then the plugin moves (new node path).
    // Our entries are replaced where they are, and theirs stays after them.
    data = read(file);
    const event = spec.events[0];
    const theirs = spec.layout === 'flat' ? { type: 'command', bash: 'echo later' } : { hooks: [{ type: 'command', command: 'echo later' }] };
    data.hooks[event].push(theirs);
    fs.writeFileSync(file, JSON.stringify(data, null, 2));
    assert.equal(installHooks(agent, MOVED).status, 'installed');
    data = read(file);
    const list = handlers(data.hooks[event], agent);
    const at = list.findIndex(ours);
    assert.ok(at >= 0 && at < list.findIndex((h) => /echo later/.test(h.command || h.bash)), 'ours replaced in place, not appended');
    assert.match(JSON.stringify(ourHandlers(data, agent)), /node22/, 'points at the new node');
    assert.doesNotMatch(JSON.stringify(ourHandlers(data, agent)), /node20/);
    if (c.user) assert.equal(fs.readFileSync(`${file}.agentdeck-backup`, 'utf8'), `${JSON.stringify(c.user, null, 2)}\n`, 'backup made once, never overwritten');

    // Uninstall: only ours go.
    assert.equal(removeHooks(agent).status, 'removed');
    assert.equal(hooksInstalled(agent), false);
    if (spec.ownFile) {
      // Ours alone, apart from the hook the user added to it by hand.
      data = read(file);
      assert.deepEqual(ourHandlers(data, agent), {});
      assert.equal(handlers(data.hooks[event], agent).length, 1);
      fs.rmSync(file);
    } else {
      data = read(file);
      assert.deepEqual(ourHandlers(data, agent), {});
      for (const [k, v] of Object.entries(c.user)) if (k !== 'hooks') assert.deepEqual(data[k], v);
      assert.match(JSON.stringify(data.hooks), /echo mine/);
      assert.match(JSON.stringify(data.hooks), /echo later/);
    }
    assert.equal(removeHooks(agent).status, 'unchanged', 'a second uninstall has nothing to do');
  });
}

test('a file that Agent Deck created is removed again on uninstall', () => {
  const file = path.join(CASES.codex.dir, 'hooks.json');
  fs.rmSync(file);
  fs.rmSync(`${file}.agentdeck-backup`);
  assert.equal(installHooks('codex', OPTIONS).status, 'installed');
  assert.equal(removeHooks('codex').status, 'removed');
  assert.equal(fs.existsSync(file), false);

  assert.equal(installHooks('copilot', OPTIONS).status, 'installed');
  assert.equal(removeHooks('copilot').status, 'removed');
  assert.equal(fs.existsSync(path.join(CASES.copilot.dir, CASES.copilot.file)), false);
  assert.ok(fs.existsSync(path.join(CASES.copilot.dir, CASES.copilot.theirs)), "the user's own hook file stays");
});

test('a file that does not parse is never overwritten', () => {
  const file = path.join(GEMINI_DIR, 'settings.json');
  const broken = '{ // Gemini settings with a comment\n  "theme": "x",\n}\n';
  fs.writeFileSync(file, broken);
  for (const result of [installHooks('gemini', OPTIONS), removeHooks('gemini')]) {
    assert.equal(result.status, 'error');
    assert.match(result.detail, /settings\.json/);
  }
  assert.equal(fs.readFileSync(file, 'utf8'), broken);
});

test('Codex and Gemini commands work in the shell each agent uses', () => {
  const codex = AGENTS.codex.handler('Stop', OPTIONS).command;
  const gemini = AGENTS.gemini.handler('AfterAgent', OPTIONS).command;
  if (process.platform === 'win32') {
    // Either no spaces at all (8.3 names) or PowerShell's call operator.
    for (const command of [codex, gemini]) assert.ok(!/\s/.test(command.replace(/ (codex|gemini) \w+$/, '').replace(/ /, '')) || command.startsWith('& "'), command);
  } else {
    assert.match(codex, /'C:\\Program Files\\Elgato\\StreamDeck\\node\\node20\.exe'/);
  }
  assert.match(codex, / codex Stop$/);
  assert.match(gemini, / gemini AfterAgent$/);
});
