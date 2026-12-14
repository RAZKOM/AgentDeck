// What Agent Deck knows about each coding agent it hooks into: where the agent
// keeps its hook configuration, which events we hook, how each event maps to a
// key state, and what the agent's process is called. Shared by bin/hook.js
// (mapping events), lib/hooks-install.js (setup) and the plugin (process lookup).
//
// Facts checked against each agent's own documentation and source on
// 2026-12-14; see the README section "Other agents" for which were tested by hand.
//
// Keep this file free of side effects and slow imports: every hook call loads it.
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const HOME = os.homedir();
const IS_WIN = process.platform === 'win32';

// ---- command lines for agents that run hooks through a shell -----------------

const shortPaths = new Map();
/** The 8.3 form of a Windows path (no spaces), or the path itself when there is none. */
function shortPath(p) {
  if (!IS_WIN || !/\s/.test(p)) return p;
  if (shortPaths.has(p)) return shortPaths.get(p);
  let short = p;
  try {
    const out = execFileSync(process.env.ComSpec || 'cmd.exe', ['/d', '/c', `for %A in ("${p}") do @echo %~sA`], {
      windowsVerbatimArguments: true,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
    }).trim();
    if (out && !/\s/.test(out)) short = out;
  } catch {}
  shortPaths.set(p, short);
  return short;
}

/**
 * One command string that runs `node hook.js <args>` from the shell an agent
 * uses for hooks: PowerShell on Windows (Codex falls back to cmd.exe when it
 * finds no PowerShell), sh or bash elsewhere. PowerShell and cmd.exe quote
 * differently, but a path without spaces needs no quotes in either, so spaces
 * are avoided through 8.3 short names. Only when a path has no short name does
 * it fall back to PowerShell's call operator, which cmd.exe does not understand.
 */
export function shellCommand(nodePath, hookScript, args) {
  if (!IS_WIN) return [nodePath, hookScript, ...args].map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, "'\\''")}'`)).join(' ');
  const node = shortPath(nodePath);
  const script = shortPath(hookScript);
  if (!/\s/.test(node + script)) return [node, script, ...args].join(' ');
  return `& "${node}" "${script}" ${args.join(' ')}`;
}

// ---- the agents ---------------------------------------------------------------

const claudeDir = () => process.env.CLAUDE_CONFIG_DIR || path.join(HOME, '.claude');
const codexDir = () => process.env.CODEX_HOME || path.join(HOME, '.codex');
const copilotDir = () => process.env.COPILOT_HOME || path.join(HOME, '.copilot');
const geminiDir = () => path.join(process.env.GEMINI_CLI_HOME || HOME, '.gemini');

/**
 * name        how the agent is called in messages
 * configDir   the agent's per-user folder; hooks are only installed when it exists
 * hookFile    the file our hooks go into
 * layout      'grouped': { Event: [{ matcher?, hooks: [handler] }] }; 'flat': { event: [handler] }
 * ownFile     the hook file belongs to Agent Deck alone (removed on uninstall once empty)
 * fileDefaults  top-level fields such a file needs
 * events      the events we hook (in this order)
 * handler     our hook entry for one event
 * states      event -> key state, or a function of the payload returning a state,
 *             { state, detail } or null (ignore). Not used for Claude Code, whose
 *             events the plugin interprets itself (lib/claude.js).
 * process     the agent's process name, preferred when walking up from the hook
 * stableParent  the agent relaunches itself in a child process of the same name;
 *             the outermost one lives as long as the session does
 * waitsFor    the hooked events the agent waits for before it carries on
 * approve     what the user must do before new or changed hooks run, if anything
 * note        anything else that can stop the hooks from running
 */
export const AGENTS = {
  claude: {
    name: 'Claude Code',
    configDir: claudeDir,
    hookFile: () => path.join(claudeDir(), 'settings.json'),
    layout: 'grouped',
    events: ['SessionStart', 'SessionEnd', 'UserPromptSubmit', 'PostToolUse', 'PostToolUseFailure', 'Notification', 'Stop', 'StopFailure'],
    handler(event, { nodePath, hookScript }) {
      // Exec form (command + args): no shell, so paths with spaces need no quoting.
      const handler = { type: 'command', command: nodePath, args: [hookScript, 'claude'], timeout: 10 };
      // Run in the background so agents never wait on us. The exception is SessionEnd:
      // Claude is exiting, and a backgrounded hook may not get the chance to report.
      if (event !== 'SessionEnd') handler.async = true;
      return handler;
    },
    process: /^claude(\.exe)?$/i,
    waitsFor: ['SessionEnd'],
  },

  // https://developers.openai.com/codex/hooks
  codex: {
    name: 'Codex',
    configDir: codexDir,
    hookFile: () => path.join(codexDir(), 'hooks.json'),
    layout: 'grouped',
    events: ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'PermissionRequest', 'Stop', 'Interrupt', 'SessionEnd'],
    handler(event, { nodePath, hookScript }) {
      // `command` is a string run by the session shell: PowerShell on Windows,
      // cmd.exe when there is none. Codex trusts a hook by a hash of this whole
      // entry, so it must come out identical on every install.
      const handler = { type: 'command', command: shellCommand(nodePath, hookScript, ['codex', event]) };
      // SessionEnd always runs synchronously; its timeout is at most 3 seconds.
      if (event === 'SessionEnd') handler.timeout = 3;
      else Object.assign(handler, { timeout: 10, async: true });
      return handler;
    },
    states: {
      SessionStart: 'start',
      UserPromptSubmit: 'busy',
      // A subagent's tool calls say nothing about whether the main turn is still going.
      PostToolUse: (p) => (p.agent_id ? null : 'busy'),
      PermissionRequest: (p) => (p.agent_id ? null : { state: 'attention', detail: 'permission prompt' }),
      Stop: 'done',
      Interrupt: 'idle',
      SessionEnd: 'end',
    },
    process: /^codex(\.exe)?$/i,
    waitsFor: ['SessionEnd'],
    approve: 'Open Codex and run /hooks once to trust them. Codex skips new or changed hooks until then.',
  },

  // https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-hooks-reference
  copilot: {
    name: 'Copilot CLI',
    configDir: copilotDir,
    // Copilot reads every file in its hooks folder, so Agent Deck gets one of its own.
    hookFile: () => path.join(copilotDir(), 'hooks', 'agentdeck.json'),
    layout: 'flat',
    ownFile: true,
    fileDefaults: (file) => ({ version: file.version ?? 1 }),
    // Copilot waits for every hook but notifications, so hook as few events as
    // will still show each state. The two failure events only fire when something fails.
    events: ['userPromptSubmitted', 'postToolUse', 'postToolUseFailure', 'notification', 'agentStop', 'errorOccurred', 'sessionEnd'],
    handler(event, { nodePath, hookScript }) {
      // exec + args: no shell, so nothing to quote and no PowerShell 7 needed on Windows.
      const handler = { type: 'command', exec: nodePath, args: [hookScript, 'copilot', event], timeoutSec: 10 };
      // Only the notifications that mean "waiting for you" (anchored regex on notification_type).
      if (event === 'notification') handler.matcher = 'permission_prompt|elicitation_dialog';
      return handler;
    },
    states: {
      userPromptSubmitted: 'busy',
      // A subagent's tool calls say nothing about whether the main turn is still going.
      postToolUse: (p) => (p.agentId || p.agent_id ? null : 'busy'),
      postToolUseFailure: (p) => (p.agentId || p.agent_id ? null : 'busy'),
      notification: (p) =>
        p.notification_type === 'permission_prompt' ? { state: 'attention', detail: 'permission prompt' }
        : p.notification_type === 'elicitation_dialog' ? { state: 'attention', detail: 'question' }
        : null,
      agentStop: 'done',
      errorOccurred: (p) => (p.recoverable === false ? { state: 'error', detail: String(p.error?.message || 'error') } : null),
      sessionEnd: 'end',
    },
    process: /^copilot(\.exe)?$/i,
    waitsFor: ['userPromptSubmitted', 'postToolUse', 'postToolUseFailure', 'agentStop', 'errorOccurred', 'sessionEnd'], // notifications are fire-and-forget
  },

  // https://geminicli.com/docs/hooks/reference/
  gemini: {
    name: 'Gemini CLI',
    configDir: geminiDir,
    hookFile: () => path.join(geminiDir(), 'settings.json'),
    layout: 'grouped',
    // Gemini waits for every hook but SessionEnd, so hook as few events as will
    // still show each state: AfterTool is what clears a permission prompt.
    events: ['BeforeAgent', 'AfterTool', 'Notification', 'AfterAgent', 'SessionEnd'],
    handler(event, { nodePath, hookScript }) {
      // Run by PowerShell on Windows (bash elsewhere). Timeout in milliseconds.
      return { name: `agentdeck-${event}`, type: 'command', command: shellCommand(nodePath, hookScript, ['gemini', event]), timeout: 5000 };
    },
    states: {
      BeforeAgent: 'busy',
      AfterTool: 'busy',
      // The only notification Gemini sends: a tool is waiting for approval.
      Notification: (p) => (p.notification_type === 'ToolPermission' ? { state: 'attention', detail: 'permission prompt' } : null),
      AfterAgent: 'done',
      // /clear ends the session but the process carries on under a new id: same key.
      SessionEnd: (p) => (p.reason === 'clear' ? null : 'end'),
    },
    stableParent: true,
    waitsFor: ['BeforeAgent', 'AfterTool', 'Notification', 'AfterAgent'], // SessionEnd is not waited for
    note: 'Gemini CLI runs hooks only in folders you trust when folder trust is on.',
  },
};

export function agentSpec(agent) {
  return Object.hasOwn(AGENTS, agent) ? AGENTS[agent] : null;
}

const pick = (obj, ...names) => {
  for (const n of names) if (obj[n] !== undefined && obj[n] !== null && obj[n] !== '') return obj[n];
  return undefined;
};

/**
 * Turn one hook call into what the plugin needs, or null when the event does not
 * change the key. `argEvent` is the event name our hook entry passes on the
 * command line; without one, the payload's own event name is used.
 */
export function mapHookEvent(agent, argEvent, payload = {}) {
  const spec = agentSpec(agent);
  if (!spec || !spec.states || !payload || typeof payload !== 'object') return null;
  const own = pick(payload, 'hook_event_name', 'hookEventName');
  // Our hook entry names its event; that wins (Copilot's notification payload says
  // "Notification" while its config key is "notification").
  const event = String(argEvent && Object.hasOwn(spec.states, argEvent) ? argEvent : own || argEvent || '');
  const rule = Object.hasOwn(spec.states, event) ? spec.states[event] : null;
  const result = typeof rule === 'function' ? rule(payload) : rule;
  if (!result) return null;
  const { state, detail } = typeof result === 'string' ? { state: result } : result;
  const sessionId = pick(payload, 'session_id', 'sessionId');
  const cwd = pick(payload, 'cwd');
  return { event, state, detail: detail ? String(detail).slice(0, 80) : undefined, sessionId: sessionId ? String(sessionId) : undefined, cwd: cwd ? String(cwd) : undefined };
}

/**
 * True when a call that arrived through Claude Code's settings came from some
 * other agent. Several agents also run the hooks they find in Claude Code's
 * settings files; their sessions must not show up as Claude Code sessions.
 */
export function foreignCaller(payload, env = {}) {
  // Claude Code always sends snake_case session_id and hook_event_name.
  // (Copilot CLI sends camelCase sessionId for camelCase event names, the Grok Build TUI always does.)
  if (!payload || typeof payload.session_id !== 'string' || typeof payload.hook_event_name !== 'string') return true;
  // Positive signal: Claude Code (2.1.x and later) gives its hooks the session id
  // in CLAUDE_CODE_SESSION_ID. It is inherited by anything started from a Claude
  // Code terminal, so only a match with the payload counts.
  if (env.CLAUDE_CODE_SESSION_ID && env.CLAUDE_CODE_SESSION_ID === payload.session_id) return false;
  // Agents that run hooks from ~/.claude/settings.json set their own variables.
  if (FOREIGN_ENV.some((name) => env[name])) return true;
  // ... and send fields Claude Code does not.
  if (payload.timestamp !== undefined) return true; // Copilot CLI, Gemini CLI, Qwen Code
  if (payload.conversation_id !== undefined || payload.cursor_version !== undefined || payload.workspace_roots !== undefined) return true; // Cursor
  if (payload.transcript_path === '') return true; // Continue CLI
  if (payload.cwd === undefined) return true; // Devin CLI
  return false;
}

const FOREIGN_ENV = [
  'DEVIN_PROJECT_DIR', // Devin CLI
  'CONTINUE_PROJECT_DIR', // Continue CLI (cn)
  'COPILOT_PROJECT_DIR', // GitHub Copilot CLI
  'CURSOR_PROJECT_DIR', // Cursor CLI agent / Grok Build desktop
  'GROK_SESSION_ID', // Grok Build TUI
  'GEMINI_SESSION_ID', // Gemini CLI
  'QWEN_PROJECT_DIR', // Qwen Code
  'FACTORY_PROJECT_DIR', // Factory Droid
];

/** Process names of other agents, for telling a Claude Code hook call from theirs by its parent process. */
export const FOREIGN_PROCESS = /^(devin|codex|copilot|cursor-agent|grok|droid|gemini|qwen|cn)(\.exe)?$/i;
