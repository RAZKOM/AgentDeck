// End-to-end: the real plugin process against a mock Stream Deck, driven through
// the real hook script. Uses throwaway config directories, so it never touches
// the user's Claude Code settings or Stream Deck profiles.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { MockStreamDeck, PLUGIN_DIR } from './mock-streamdeck.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-test-'));
const env = {
  AGENTDECK_HOME: path.join(tmp, 'agentdeck'),
  CLAUDE_CONFIG_DIR: path.join(tmp, 'claude'),
  AGENTDECK_DEBUG: '1',
};
fs.mkdirSync(path.join(env.CLAUDE_CONFIG_DIR, 'sessions'), { recursive: true });
fs.writeFileSync(path.join(env.CLAUDE_CONFIG_DIR, 'settings.json'), JSON.stringify({ model: 'x', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo mine' }] }] } }, null, 2));

const HOOK = path.join(PLUGIN_DIR, 'bin', 'hook.js');
function hook(args, stdin) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [HOOK, ...args], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (c) => (out += c));
    child.stderr.on('data', (c) => (out += c));
    child.on('exit', (code) => resolve({ code, out }));
    child.stdin.end(stdin || '');
  });
}
const claudeHook = (event, extra = {}, session = 'sess-1') =>
  hook(['claude'], JSON.stringify({ hook_event_name: event, session_id: session, cwd: 'C:\\work\\MyProject', ...extra }));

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

  await t.test('status command lists sessions', async () => {
    const result = await hook(['status']);
    assert.equal(result.code, 0);
    assert.deepEqual(JSON.parse(result.out).sessions, []);
  });
});
