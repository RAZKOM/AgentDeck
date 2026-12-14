// End-to-end: the real plugin process against a mock Stream Deck, driven through
// the real hook script. Uses throwaway config directories, so it never touches
// the user's Claude Code settings or Stream Deck profiles.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { MockStreamDeck, PLUGIN_DIR } from './mock-streamdeck.mjs';

const fixture = (agent) => JSON.parse(fs.readFileSync(fileURLToPath(new URL(`./fixtures/${agent}.json`, import.meta.url)), 'utf8'));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-test-'));
const env = {
  AGENTDECK_HOME: path.join(tmp, 'agentdeck'),
  CLAUDE_CONFIG_DIR: path.join(tmp, 'claude'),
  CODEX_HOME: path.join(tmp, 'codex'),
  GEMINI_CLI_HOME: path.join(tmp, 'gemini-home'),
  COPILOT_HOME: path.join(tmp, 'copilot'),
  AGENTDECK_DEBUG: '1',
};
fs.mkdirSync(path.join(env.CLAUDE_CONFIG_DIR, 'sessions'), { recursive: true });
fs.writeFileSync(path.join(env.CLAUDE_CONFIG_DIR, 'settings.json'), JSON.stringify({ model: 'x', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo mine' }] }] } }, null, 2));
fs.mkdirSync(env.CODEX_HOME, { recursive: true });
fs.writeFileSync(path.join(env.CODEX_HOME, 'hooks.json'), JSON.stringify({ description: 'mine', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo codex mine', timeout: 5 }] }] } }, null, 2));
fs.mkdirSync(path.join(env.COPILOT_HOME, 'hooks'), { recursive: true });
const COPILOT_MINE = JSON.stringify({ version: 1, hooks: { agentStop: [{ type: 'command', bash: 'echo mine', powershell: 'echo mine' }] } }, null, 2);
fs.writeFileSync(path.join(env.COPILOT_HOME, 'hooks', 'mine.json'), COPILOT_MINE);
const GEMINI_DIR = path.join(env.GEMINI_CLI_HOME, '.gemini');
fs.mkdirSync(GEMINI_DIR, { recursive: true });
fs.writeFileSync(path.join(GEMINI_DIR, 'settings.json'), JSON.stringify({ theme: 'Dracula', hooksConfig: { enabled: true }, hooks: { AfterAgent: [{ hooks: [{ name: 'mine', type: 'command', command: 'echo gemini mine' }] }] } }, null, 2));

const HOOK = path.join(PLUGIN_DIR, 'bin', 'hook.js');
function hook(args, stdin, extraEnv = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [HOOK, ...args], { env: { ...process.env, ...env, ...extraEnv }, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (c) => (out += c));
    child.stderr.on('data', (c) => (out += c));
    child.on('exit', (code) => resolve({ code, out }));
    child.stdin.end(stdin || '');
  });
}
const claudeHook = (event, extra = {}, session = 'sess-1') =>
  hook(['claude'], JSON.stringify({ hook_event_name: event, session_id: session, cwd: 'C:\\work\\MyProject', ...extra }));

/** Our hook entries in an agent's hook file, by event. */
function ourEntries(file, layout = 'grouped') {
  const { hooks } = JSON.parse(fs.readFileSync(file, 'utf8'));
  const out = {};
  for (const [event, list] of Object.entries(hooks)) {
    const handlers = layout === 'flat' ? list : list.flatMap((g) => g.hooks);
    const ours = handlers.filter((h) => /agentdeck[^"']*hook\.js/i.test([h.command, h.bash, h.powershell, ...(h.args || [])].join(' ')));
    if (ours.length) out[event] = ours;
  }
  return out;
}

/**
 * A stand-in for an agent's process (test/fake-agent.mjs), started through a
 * shell as an agent is from a terminal. Hooks it runs report it as their session's
 * process, so a test can end the session by ending the process.
 */
class FakeAgent {
  constructor() {
    const script = fileURLToPath(new URL('./fake-agent.mjs', import.meta.url));
    this.child = spawn(`"${process.execPath}" "${script}" "${HOOK}"`, { shell: true, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'inherit'] });
    this.replies = new Map();
    this.next = 1;
    let buffer = '';
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk) => {
      buffer += chunk;
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const { id, code, out } = JSON.parse(buffer.slice(0, nl));
        buffer = buffer.slice(nl + 1);
        this.replies.get(id)?.({ code, out });
      }
    });
    this.exited = new Promise((resolve) => this.child.on('exit', resolve));
    this.child.stdin.on('error', () => {});
  }
  run(spec) {
    const id = this.next++;
    return new Promise((resolve) => {
      this.replies.set(id, resolve);
      this.child.stdin.write(`${JSON.stringify({ id, run: spec })}\n`);
    });
  }
  /** Run `hook.js <agent> <event>` directly (no shell), with the payload on stdin. */
  hook(agent, event, payload) {
    return this.run({ kind: 'exec', args: [agent, event], stdin: JSON.stringify(payload) });
  }
  /** Run an installed hook command line through the shell the agent would use. */
  shell(kind, command, payload) {
    return this.run({ kind, command, stdin: JSON.stringify(payload) });
  }
  exit() {
    if (this.child.exitCode === null && this.child.stdin.writable) this.child.stdin.end('{"exit":true}\n');
    return this.exited;
  }
}
const SILENT = { code: 0, out: '' };
const keyWith = (re) => ['A', 'B', 'C'].find((c) => re.test(sd.text(c)));

const sd = new MockStreamDeck({ env });
// Whether a finished session flashes normally depends on which window is in front
// on the machine running the test; switch that off so the run is deterministic.
sd.globalSettings = { ackOnFocus: false };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('agent deck plugin', async (t) => {
  await sd.start();
  await sd.launchPlugin();
  t.after(() => sd.stop());

  await t.test('paints empty slots when they appear', async () => {
    sd.appear('A', 0, 0);
    sd.appear('B', 1, 0);
    sd.appear('C', 2, 0);
    await sd.until(() => sd.images.size === 3, 'three empty slots');
    assert.equal(sd.text('A'), '');
    assert.match(sd.images.get('A'), /stroke-dasharray/);
  });

  await t.test('installs Claude Code hooks without disturbing existing ones', async () => {
    const settings = JSON.parse(fs.readFileSync(path.join(env.CLAUDE_CONFIG_DIR, 'settings.json'), 'utf8'));
    assert.equal(settings.model, 'x');
    assert.equal(settings.hooks.Stop[0].hooks[0].command, 'echo mine');
    for (const event of ['SessionStart', 'SessionEnd', 'UserPromptSubmit', 'Notification', 'Stop']) {
      const ours = settings.hooks[event].flatMap((g) => g.hooks).filter((h) => (h.args || []).some((a) => /hook\.js$/.test(a)));
      assert.equal(ours.length, 1, `${event} hook present exactly once`);
      assert.equal(ours[0].command, process.execPath);
    }
    assert.ok(fs.existsSync(path.join(env.CLAUDE_CONFIG_DIR, 'settings.json.agentdeck-backup')));
  });

  await t.test('hook script is silent and succeeds', async () => {
    const result = await claudeHook('SessionStart', { source: 'startup' });
    assert.deepEqual(result, { code: 0, out: '' });
  });

  await t.test('a new session spawns on the first free key', async () => {
    await sd.until(() => /MyProject/.test(sd.text('A')), 'session on key A');
    assert.match(sd.text('A'), /CLAUDE/);
    assert.match(sd.text('A'), /IDLE/);
    assert.equal(sd.text('B'), '');
  });

  await t.test('prompt -> working', async () => {
    await claudeHook('UserPromptSubmit', { prompt: 'hi', session_title: 'Fix the login bug' });
    await sd.until(() => /WORKING/.test(sd.text('A')), 'working state');
    assert.match(sd.text('A'), /Fix the login/);
  });

  await t.test('permission prompt flashes until pressed', async () => {
    await claudeHook('Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission' });
    await sd.until(() => /PERMISSION/.test(sd.text('A')), 'attention state');
    const from = sd.imageLog.length;
    await sleep(1300);
    const colours = new Set(sd.imageLog.slice(from).filter((e) => e.context === 'A').map((e) => /<rect width="144" height="144"[^>]*fill="(#\w+)"/.exec(e.svg)[1]));
    assert.ok(colours.has('#ffb020') && colours.has('#3a2900'), `flashes between two colours, saw ${[...colours]}`);

    sd.press('A');
    await sleep(900);
    const after = sd.imageLog.length;
    await sleep(1200);
    assert.equal(sd.imageLog.slice(after).filter((e) => e.context === 'A').length, 0, 'no more repaints after the press');
    assert.equal(sd.background('A'), '#3a2900');
    assert.match(sd.text('A'), /PERMISSION/);
  });

  await t.test('answering the prompt in the terminal clears it', async () => {
    await claudeHook('Notification', { notification_type: 'permission_prompt' }); // same state again: must not re-flash
    await sleep(300);
    assert.equal(sd.background('A'), '#3a2900');
    await claudeHook('PostToolUse', { tool_name: 'Bash' });
    await sd.until(() => /WORKING/.test(sd.text('A')), 'back to working');
  });

  await t.test('finishing a turn flashes DONE, and a press settles it to idle', async () => {
    await claudeHook('Stop', {});
    await sd.until(() => /DONE/.test(sd.text('A')), 'done state');
    const from = sd.imageLog.length;
    await sleep(1200);
    assert.ok(sd.imageLog.slice(from).some((e) => e.context === 'A' && e.svg.includes('fill="#22c55e"')), 'done flashes green');
    sd.press('A');
    await sd.until(() => /IDLE/.test(sd.text('A')), 'idle after press');
  });

  await t.test('subagent tool calls do not un-finish a session', async () => {
    await claudeHook('PostToolUse', { tool_name: 'Read', agent_id: 'sub-1' });
    await sleep(300);
    assert.match(sd.text('A'), /IDLE/);
  });

  await t.test('a turn that ends with background work still running is not done', async () => {
    // Claude Code's session list keeps saying "busy" while subagents run after the
    // turn, says "shell" for background commands, and "idle" once nothing is left.
    const { sessions } = JSON.parse((await hook(['status'])).out);
    const pid = sessions.find((s) => s.agent === 'claude').pid || process.pid;
    const file = path.join(env.CLAUDE_CONFIG_DIR, 'sessions', `${pid}.json`);
    const registry = (status) =>
      fs.writeFileSync(file, JSON.stringify({ pid, sessionId: 'sess-1', kind: 'interactive', cwd: 'C:\\work\\MyProject', status, statusUpdatedAt: Date.now() }));
    const doneSince = (from) => sd.imageLog.slice(from).some((e) => e.context === 'A' && />DONE</.test(e.svg));

    registry('busy');
    await claudeHook('UserPromptSubmit', { prompt: 'run the checks with subagents' });
    await sd.until(() => /WORKING/.test(sd.text('A')), 'working');
    const from = sd.imageLog.length;

    await claudeHook('Stop', {}); // the coordinator pauses; a subagent is still going
    await sd.until(() => /BACKGROUND/.test(sd.text('A')), 'waiting on a subagent');
    assert.equal(sd.background('A'), '#0f1f3a', 'same colour as working');

    await claudeHook('PostToolUse', { tool_name: 'Bash' }); // the subagent reported back
    await sd.until(() => /WORKING/.test(sd.text('A')), 'working again');

    registry('shell'); // the turn ends again, this time with a background command running
    await claudeHook('Stop', {});
    await sd.until(() => /BACKGROUND/.test(sd.text('A')), 'waiting on a background command');
    await sleep(700);
    assert.match(sd.text('A'), /BACKGROUND/);
    assert.equal(doneSince(from), false, 'never showed DONE while work was outstanding');

    registry('idle'); // nothing left running
    await sd.until(() => /DONE/.test(sd.text('A')), 'done once the background work finished');
    sd.press('A');
    await sd.until(() => /IDLE/.test(sd.text('A')), 'idle after press');
    fs.rmSync(file);
  });

  await t.test('other agents get buttons through the generic API', async () => {
    assert.equal((await hook(['notify', 'start', '--agent', 'aider', '--id', 'x1', '--title', 'refactor db', '--cwd', '/home/me/api'])).code, 0);
    await sd.until(() => /AIDER/.test(sd.text('B')), 'second session on key B');
    assert.match(sd.text('B'), /api/);
    assert.match(sd.text('A'), /MyProject/, 'first session did not move');
    await hook(['notify', 'attention', '--agent', 'aider', '--id', 'x1', '--detail', 'question']);
    await sd.until(() => /QUESTION/.test(sd.text('B')), 'generic attention');
  });

  await t.test('more sessions than keys turns the last key into a pager', async () => {
    await hook(['notify', 'start', '--agent', 'codex', '--id', 'x2', '--cwd', '/p/two']);
    await sd.until(() => /CODEX/.test(sd.text('C')), 'third key filled');
    await hook(['notify', 'start', '--agent', 'codex', '--id', 'x3', '--cwd', '/p/three']);
    await sd.until(() => /\+2/.test(sd.text('C')), 'pager key');
    assert.match(sd.text('C'), /page 1\/2/);
    assert.match(sd.text('A'), /MyProject/);
    assert.match(sd.text('B'), /api/);
    sd.press('C');
    await sd.until(() => /two/.test(sd.text('A')) && /three/.test(sd.text('B')), 'second page');
    // A hidden session needing attention lights the pager and pressing it jumps there.
    await claudeHook('Notification', { notification_type: 'permission_prompt' });
    await sd.until(() => /2 need you/.test(sd.text('C')), 'pager counts hidden sessions that need the user');
    sd.press('C');
    await sd.until(() => /MyProject/.test(sd.text('A')), 'jumped to the page with the waiting session');
  });

  await t.test('sessions disappear live when they end', async () => {
    await hook(['notify', 'end', '--agent', 'codex', '--id', 'x2']);
    await hook(['notify', 'end', '--agent', 'codex', '--id', 'x3']);
    await sd.until(() => sd.text('C') === '', 'pager gone');
    await claudeHook('SessionEnd', { reason: 'prompt_input_exit' });
    await sd.until(() => !/MyProject/.test(sd.text('A') + sd.text('B')), 'claude session removed');
    await hook(['notify', 'end', '--agent', 'aider', '--id', 'x1']);
    await sd.until(() => ['A', 'B', 'C'].every((c) => sd.text(c) === ''), 'all keys empty');
  });

  await t.test('installs Codex hooks next to the user\'s own', async () => {
    const file = path.join(env.CODEX_HOME, 'hooks.json');
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(Object.keys(data).sort(), ['description', 'hooks'], 'Codex rejects any other top-level key');
    assert.equal(data.hooks.Stop[0].hooks[0].command, 'echo codex mine', 'user hook kept, and first');
    const ours = ourEntries(file);
    assert.deepEqual(Object.keys(ours).sort(), ['Interrupt', 'PermissionRequest', 'PostToolUse', 'SessionEnd', 'SessionStart', 'Stop', 'UserPromptSubmit']);
    for (const [event, list] of Object.entries(ours)) {
      const [h] = list;
      assert.equal(list.length, 1, `${event} once`);
      assert.equal(h.type, 'command');
      assert.equal(typeof h.command, 'string', 'Codex takes a command string');
      assert.match(h.command, new RegExp(` codex ${event}$`));
      if (event === 'SessionEnd') {
        assert.equal(h.async, undefined, 'SessionEnd is always synchronous');
        assert.ok(h.timeout <= 3, 'Codex caps SessionEnd at 3 s');
      } else assert.equal(h.async, true, `${event} runs in the background`);
    }
    assert.ok(fs.existsSync(`${file}.agentdeck-backup`));
  });

  await t.test('installs Copilot CLI hooks in a file of their own', async () => {
    assert.equal(fs.readFileSync(path.join(env.COPILOT_HOME, 'hooks', 'mine.json'), 'utf8'), COPILOT_MINE, "the user's hook file is untouched");
    const file = path.join(env.COPILOT_HOME, 'hooks', 'agentdeck.json');
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(data.version, 1);
    const ours = ourEntries(file, 'flat');
    assert.deepEqual(Object.keys(ours).sort(), ['agentStop', 'errorOccurred', 'notification', 'postToolUse', 'postToolUseFailure', 'sessionEnd', 'userPromptSubmitted'], 'no preToolUse: Copilot waits for each hook');
    for (const [event, [h]] of Object.entries(ours)) {
      assert.equal(h.exec, process.execPath, 'run without a shell');
      assert.deepEqual(h.args.slice(1), ['copilot', event]);
      assert.equal(h.bash ?? h.powershell ?? h.command, undefined, 'exec cannot be combined with shell commands');
      assert.ok(h.timeoutSec > 0);
    }
    assert.equal(ours.notification[0].matcher, 'permission_prompt|elicitation_dialog');
  });

  await t.test('installs Gemini CLI hooks next to the user\'s own', async () => {
    const file = path.join(GEMINI_DIR, 'settings.json');
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(data.theme, 'Dracula');
    assert.deepEqual(data.hooksConfig, { enabled: true }, 'hooksConfig left alone');
    assert.equal(data.hooks.AfterAgent[0].hooks[0].command, 'echo gemini mine');
    const ours = ourEntries(file);
    assert.deepEqual(Object.keys(ours).sort(), ['AfterAgent', 'AfterTool', 'BeforeAgent', 'Notification', 'SessionEnd'], 'the fewest events, since Gemini waits for each');
    for (const [event, [h]] of Object.entries(ours)) {
      assert.equal(h.type, 'command');
      assert.match(h.command, new RegExp(` gemini ${event}$`));
      assert.equal(h.timeout, 5000, 'milliseconds');
      assert.equal(h.async, undefined, 'Gemini has no background hooks');
    }
    assert.ok(fs.existsSync(`${file}.agentdeck-backup`));
  });

  await t.test('a hook for an unknown agent or with a broken payload still exits 0 silently', async () => {
    assert.deepEqual(await hook(['codex', 'Stop'], 'not json'), SILENT);
    assert.deepEqual(await hook(['someagent', 'Stop'], '{}'), SILENT);
    assert.deepEqual(await hook(['codex', 'NoSuchEvent'], JSON.stringify({ ...fixture('codex').Stop, hook_event_name: 'NoSuchEvent' })), SILENT);
    assert.deepEqual(await hook(['gemini', 'AfterAgent'], ''), SILENT);
    await sleep(300);
    assert.equal(keyWith(/CODEX|GEMINI/), undefined, 'none of these made a key');
  });

  await t.test('Codex: the installed command runs from PowerShell and cmd, silently', async () => {
    const events = fixture('codex');
    const { SessionStart: [entry] } = ourEntries(path.join(env.CODEX_HOME, 'hooks.json'));
    const codex = new FakeAgent();
    t.after(() => codex.exit());
    for (const kind of process.platform === 'win32' ? ['powershell', 'cmd'] : ['sh']) {
      assert.deepEqual(await codex.shell(kind, entry.command, events.SessionStart), SILENT, `${kind}: exit 0, no output`);
    }
    await sd.until(() => keyWith(/CodexProject/), 'codex session appears on its first hook');
    const key = keyWith(/CodexProject/);
    assert.match(sd.text(key), /CODEX/);
    assert.match(sd.text(key), /IDLE/);

    const send = (event, extra = {}) => codex.hook('codex', event, { ...events[event], ...extra });
    assert.deepEqual(await send('UserPromptSubmit'), SILENT);
    await sd.until(() => /WORKING/.test(sd.text(key)), 'codex working');

    await send('PermissionRequest');
    await sd.until(() => /PERMISSION/.test(sd.text(key)), 'codex permission');
    const from = sd.imageLog.length;
    await sleep(1200);
    assert.ok(sd.imageLog.slice(from).some((e) => e.context === key && e.svg.includes('fill="#ffb020"')), 'permission flashes amber');

    await send('PostToolUse'); // approved, the tool ran
    await sd.until(() => /WORKING/.test(sd.text(key)), 'codex working after approval');

    await send('Stop');
    await sd.until(() => /DONE/.test(sd.text(key)), 'codex done');
    sd.press(key);
    await sd.until(() => /IDLE/.test(sd.text(key)), 'codex idle after press');

    await send('PostToolUse', { agent_id: 'sub-1' }); // a subagent's tool call
    await sleep(300);
    assert.match(sd.text(key), /IDLE/, 'subagent tool calls do not un-finish a session');

    await send('UserPromptSubmit');
    await sd.until(() => /WORKING/.test(sd.text(key)), 'codex working again');
    await send('Interrupt'); // Esc in the middle of a turn
    await sd.until(() => /IDLE/.test(sd.text(key)), 'interrupt settles to idle');

    // A new session in the same Codex process (/new) keeps the key.
    await send('UserPromptSubmit', { session_id: '019b2c1e-codex-0002' });
    await sd.until(() => /WORKING/.test(sd.text(key)), 'same key for the next session');
    assert.equal(['A', 'B', 'C'].filter((c) => /CODEX/.test(sd.text(c))).length, 1);

    assert.deepEqual(await send('SessionEnd', { session_id: '019b2c1e-codex-0002' }), SILENT);
    await sd.until(() => /IDLE/.test(sd.text(key)), 'idle while Codex exits');
    await codex.exit();
    await sd.until(() => !keyWith(/CODEX/), 'codex key cleared once its process is gone');
  });

  await t.test('Copilot CLI events drive the key', async () => {
    const events = fixture('copilot');
    const copilot = new FakeAgent();
    const send = (event, extra = {}) => copilot.hook('copilot', event, { ...events[event], ...extra });
    assert.deepEqual(await send('userPromptSubmitted'), SILENT);
    await sd.until(() => keyWith(/CopilotApp/), 'copilot session appears on its first prompt');
    const key = keyWith(/CopilotApp/);
    assert.match(sd.text(key), /COPILOT/);
    assert.match(sd.text(key), /WORKING/);

    await send('notification');
    await sd.until(() => /PERMISSION/.test(sd.text(key)), 'copilot permission');
    await send('postToolUse');
    await sd.until(() => /WORKING/.test(sd.text(key)), 'copilot working after approval');
    await send('notification', { notification_type: 'elicitation_dialog', message: 'Which database?' });
    await sd.until(() => /QUESTION/.test(sd.text(key)), 'copilot question');
    await send('postToolUseFailure');
    await sd.until(() => /WORKING/.test(sd.text(key)), 'copilot working after a failed tool');
    await send('notification', { notification_type: 'agent_idle' }); // a background agent: not ours to show
    await send('postToolUse', { agentId: 'sub-1' });
    await sleep(300);
    assert.match(sd.text(key), /WORKING/);

    await send('agentStop');
    await sd.until(() => /DONE/.test(sd.text(key)), 'copilot done');
    sd.press(key);
    await sd.until(() => /IDLE/.test(sd.text(key)), 'copilot idle after press');

    await send('userPromptSubmitted');
    await send('errorOccurred', { recoverable: true }); // retried by Copilot itself
    await sleep(300);
    assert.match(sd.text(key), /WORKING/, 'recoverable errors are not shown');
    await send('errorOccurred');
    await sd.until(() => /ERROR/.test(sd.text(key)), 'copilot error');
    await send('agentStop');
    await sleep(300);
    assert.match(sd.text(key), /ERROR/, 'the stop after an error does not hide it');

    // /clear ends the session; the process carries on with a new one on the same key.
    await send('sessionEnd', { reason: 'complete' });
    await send('userPromptSubmitted', { sessionId: 'c0b1-copilot-0002' });
    await sd.until(() => /WORKING/.test(sd.text(key)), 'same key after /clear');
    // Copilot runs the /clear end hook in the background: it may arrive after the next prompt.
    await send('userPromptSubmitted', { sessionId: 'c0b1-copilot-0003' });
    await send('sessionEnd', { sessionId: 'c0b1-copilot-0002', reason: 'complete' });
    await sleep(400);
    assert.match(sd.text(key), /WORKING/, 'a late end of the previous session does not touch the new one');
    await sleep(5500); // longer than the grace period for an ended session's process
    assert.match(sd.text(key), /CopilotApp/, 'the key stays while the process runs');

    // The terminal is closed: no end event at all, only the process going away.
    await copilot.exit();
    await sd.until(() => !keyWith(/COPILOT/), 'copilot key cleared when its process is gone');
  });

  await t.test('Gemini CLI events drive the key', async () => {
    const events = fixture('gemini');
    const { BeforeAgent: [entry] } = ourEntries(path.join(GEMINI_DIR, 'settings.json'));
    const gemini = new FakeAgent();
    t.after(() => gemini.exit());
    // Gemini runs hooks through PowerShell on Windows and appends an exit-code check.
    const command = process.platform === 'win32' ? `${entry.command}; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }` : entry.command;
    assert.deepEqual(await gemini.shell(process.platform === 'win32' ? 'powershell' : 'sh', command, events.BeforeAgent), SILENT);
    await sd.until(() => keyWith(/GeminiProj/), 'gemini session appears on its first prompt');
    const key = keyWith(/GeminiProj/);
    assert.match(sd.text(key), /GEMINI/);
    assert.match(sd.text(key), /WORKING/);

    const send = (event, extra = {}) => gemini.hook('gemini', event, { ...events[event], ...extra });
    await send('Notification');
    await sd.until(() => /PERMISSION/.test(sd.text(key)), 'gemini permission');
    await send('AfterTool');
    await sd.until(() => /WORKING/.test(sd.text(key)), 'gemini working after approval');
    await send('Notification', { notification_type: 'SomethingElse' });
    await sleep(300);
    assert.match(sd.text(key), /WORKING/, 'only tool permission notifications need the user');
    await send('AfterAgent');
    await sd.until(() => /DONE/.test(sd.text(key)), 'gemini done');
    sd.press(key);
    await sd.until(() => /IDLE/.test(sd.text(key)), 'gemini idle after press');

    // /clear: the session ends, the process carries on under a new id, on the same key.
    await send('SessionEnd', { reason: 'clear' });
    await send('BeforeAgent', { session_id: '6f1c2d3e-gemini-0002' });
    await sd.until(() => /WORKING/.test(sd.text(key)), 'same key after /clear');
    assert.equal(['A', 'B', 'C'].filter((c) => /GEMINI/.test(sd.text(c))).length, 1);

    assert.deepEqual(await send('SessionEnd', { session_id: '6f1c2d3e-gemini-0002' }), SILENT);
    await sd.until(() => /IDLE/.test(sd.text(key)), 'idle while Gemini exits');
    await send('AfterAgent', { session_id: '6f1c2d3e-gemini-0002' }); // a straggler after the end
    await sleep(400);
    assert.match(sd.text(key), /IDLE/, 'an event after the end changes nothing');
    await gemini.exit();
    await sd.until(() => !keyWith(/GEMINI/), 'gemini key cleared once its process is gone');
  });

  await t.test('Claude mode ignores calls from other agents', async () => {
    // GitHub Copilot CLI, for one, runs hooks from project .claude/settings.json and sends camelCase.
    const base = { hook_event_name: 'UserPromptSubmit', session_id: 'f-1', cwd: 'C:\\work\\Foreign', transcript_path: 'C:\\Users\\me\\.claude\\projects\\x\\f-1.jsonl', prompt: 'hi' };
    const callers = [
      ['Copilot CLI, camelCase', [{ sessionId: 'f-1', timestamp: 1765700000000, cwd: base.cwd, prompt: 'hi' }]],
      ['Copilot CLI, Claude-style names', [{ ...base, timestamp: '2026-12-14T10:00:00Z' }]],
      ['Continue CLI', [{ ...base, transcript_path: '' }, { CONTINUE_PROJECT_DIR: base.cwd }]],
      ['Devin CLI', [(({ cwd, ...rest }) => rest)(base), { DEVIN_PROJECT_DIR: base.cwd }]],
      ['Cursor', [{ ...base, conversation_id: 'c1', cursor_version: '2.0', workspace_roots: [base.cwd] }]],
      ['Grok Build TUI', [{ hookEventName: 'UserPromptSubmit', sessionId: 'f-1', cwd: base.cwd }, { GROK_SESSION_ID: 'f-1' }]],
      ['an agent with only its env var to tell', [base, { DEVIN_PROJECT_DIR: base.cwd }]],
    ];
    for (const [who, [payload, extraEnv]] of callers) {
      assert.deepEqual(await hook(['claude'], JSON.stringify(payload), extraEnv), { code: 0, out: '' }, who);
    }
    await sleep(500);
    assert.equal(keyWith(/Foreign/), undefined);
    const { sessions } = JSON.parse((await hook(['status'])).out);
    assert.deepEqual(sessions, [], 'no session was created');

    // Claude Code started from a Devin terminal still counts: its own session id variable matches.
    await hook(['claude'], JSON.stringify(base), { DEVIN_PROJECT_DIR: base.cwd, CLAUDE_CODE_SESSION_ID: 'f-1' });
    await sd.until(() => keyWith(/Foreign/), 'a real Claude Code call is accepted');
    await hook(['claude'], JSON.stringify({ ...base, hook_event_name: 'SessionEnd', reason: 'other' }), { CLAUDE_CODE_SESSION_ID: 'f-1' });
    await sd.until(() => !keyWith(/Foreign/), 'and ends');
  });

  await t.test('status command lists sessions', async () => {
    const result = await hook(['status']);
    assert.equal(result.code, 0);
    assert.deepEqual(JSON.parse(result.out).sessions, []);
  });
});
