// Agent Deck: Stream Deck plugin entry point. Launched by the Stream Deck app.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseLaunchArgs, StreamDeck } from '../lib/streamdeck.js';
import { SessionStore, STATES } from '../lib/sessions.js';
import { Board } from '../lib/board.js';
import { createFocus } from '../lib/focus/index.js';
import { ClaudeAdapter, isAlive } from '../lib/claude.js';
import { HookedAgents, SHELLS } from '../lib/hooked.js';
import { installAllHooks, hookStatus, hookTarget } from '../lib/hooks-install.js';
import { startServer } from '../lib/server.js';
import { SLOT_ACTION, DEVICES_FILE, writeFileAtomic } from '../lib/paths.js';
import { projectName } from '../lib/sessions.js';
import { log, debug } from '../lib/log.js';

const HOOK_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'hook.js');

const DEFAULTS = {
  flashOnDone: true, // flash when an agent finishes a turn, not only when it is blocked
  waitForBackground: true, // a turn that ends with subagents or background commands running is not done yet
  flashHz: 2,
  animateBusy: true,
  emptyStyle: 'outline', // or 'blank'
  ackOnFocus: true, // looking at the agent's terminal counts as "seen"
  manageHooks: true, // keep the agent hooks installed (each agent that is set up on this machine)
};

process.on('uncaughtException', (err) => log('uncaught', err));
process.on('unhandledRejection', (err) => log('unhandled', err));

const launch = parseLaunchArgs(process.argv);
if (!launch.port || !launch.pluginUUID) {
  process.stderr.write('This is a Stream Deck plugin; it is started by the Stream Deck app.\n');
  process.exit(1);
}

const settings = { ...DEFAULTS };
const store = new SessionStore();
const focus = createFocus();
const sd = new StreamDeck(launch);
const claude = new ClaudeAdapter({ store, focus });
const hooked = new HookedAgents({ store, focus });
const board = new Board({
  sd,
  store,
  onPress: (session) => focus.focus(session, projectName(session.cwd)),
});

// ---- devices (remembered so `setup` knows each deck's grid size) -------------
const devices = new Map();
function rememberDevice(id, info) {
  if (!id || !info) return;
  devices.set(id, { id, name: info.name, type: info.type, columns: info.size?.columns, rows: info.size?.rows });
  try {
    writeFileAtomic(DEVICES_FILE, JSON.stringify([...devices.values()], null, 2));
  } catch (err) {
    log('could not save devices', err.message);
  }
}
for (const d of launch.info?.devices || []) rememberDevice(d.id, d);

// ---- settings ----------------------------------------------------------------
let hooksChecked = false;
function applySettings(incoming = {}) {
  for (const key of Object.keys(DEFAULTS)) if (incoming[key] !== undefined) settings[key] = incoming[key];
  store.flashOnDone = Boolean(settings.flashOnDone);
  claude.ackOnFocus = Boolean(settings.ackOnFocus);
  hooked.ackOnFocus = Boolean(settings.ackOnFocus);
  claude.waitForBackground = Boolean(settings.waitForBackground);
  board.setOptions({ flashHz: settings.flashHz, animateBusy: settings.animateBusy, emptyStyle: settings.emptyStyle });
  if (!hooksChecked) {
    hooksChecked = true;
    if (settings.manageHooks) {
      const results = installAllHooks({ nodePath: process.execPath, hookScript: HOOK_SCRIPT });
      for (const [agent, result] of Object.entries(results)) log(`${agent} hooks:`, result.status, result.detail || '');
      // An agent installed while Stream Deck runs gets its hooks within a minute.
      let waiting = Object.keys(results).filter((agent) => results[agent].status === 'skipped');
      const timer = setInterval(() => {
        if (!settings.manageHooks || !waiting.length) return;
        const ready = waiting.filter((agent) => hookTarget(agent).present);
        if (!ready.length) return;
        waiting = waiting.filter((agent) => !ready.includes(agent));
        for (const [agent, result] of Object.entries(installAllHooks({ nodePath: process.execPath, hookScript: HOOK_SCRIPT }, ready))) {
          log(`${agent} hooks:`, result.status, result.detail || '');
        }
      }, 60000);
      timer.unref();
    }
  }
}

// ---- Stream Deck events --------------------------------------------------------
sd.on('connected', () => {
  log('connected to Stream Deck', launch.info?.application?.version || '');
  sd.getGlobalSettings();
});
sd.on('disconnected', () => {
  log('Stream Deck went away, exiting');
  focus.dispose();
  process.exit(0);
});
sd.on('didReceiveGlobalSettings', (ev) => applySettings(ev.payload?.settings));
sd.on('deviceDidConnect', (ev) => rememberDevice(ev.device, ev.deviceInfo));
sd.on('willAppear', (ev) => {
  if (ev.action !== SLOT_ACTION || ev.payload?.isInMultiAction || !ev.payload?.coordinates) return;
  board.slotAppeared({
    context: ev.context,
    device: ev.device,
    col: ev.payload.coordinates.column,
    row: ev.payload.coordinates.row,
  });
});
sd.on('willDisappear', (ev) => board.slotDisappeared(ev.context));
sd.on('keyDown', (ev) => {
  if (ev.action === SLOT_ACTION) board.keyDown(ev.context);
});
sd.on('systemDidWakeUp', () => board.setOptions({}));
sd.on('sendToPlugin', (ev) => {
  if (ev.payload?.type !== 'status') return;
  sd.sendToPropertyInspector(ev.context, {
    type: 'status',
    sessions: store.list().map((s) => ({ agent: s.agent, name: projectName(s.cwd) || s.title, state: s.state })),
    slots: board.slots.size,
    hooks: hookStatus(),
    platform: process.platform,
  });
});

// ---- generic agents (bin/hook.js notify / run) ---------------------------------
async function handleGenericEvent(body) {
  const agent = String(body.agent || 'agent').replace(/[^\w.-]/g, '').slice(0, 24) || 'agent';
  let pid = Number.isInteger(body.pid) ? body.pid : null;
  if (!pid && !body.id && body.proc?.pid) {
    // Called from inside an agent: the session is the nearest ancestor that is not a shell.
    const chain = (await focus.chain(body.proc.pid)).slice(1);
    pid = chain.find((p) => !SHELLS.test(p.name))?.pid || null;
  }
  const id = body.id ? String(body.id).slice(0, 80) : pid;
  if (!id) return { ok: false, error: 'cannot identify the session; pass --id or --pid' };
  const key = `${agent}:${id}`;
  const state = String(body.state || '');
  if (state === 'end') {
    store.remove(key);
    return { ok: true };
  }
  // The caller's working directory only names a session the first time we see it.
  const cwd = body.cwd || (store.get(key) ? undefined : body.defaultCwd);
  store.upsert(key, { agent, pid, cwd, title: body.title });
  if (state === 'start') return { ok: true };
  if (!STATES.includes(state)) return { ok: false, error: `unknown state "${state}"` };
  store.setState(key, state, { detail: body.detail ? String(body.detail).slice(0, 80) : '' });
  return { ok: true };
}

// ---- housekeeping ---------------------------------------------------------------
setInterval(() => {
  // Sessions whose process is gone (crash, closed terminal) lose their button.
  for (const s of store.list()) if (s.agent !== 'claude' && s.pid && !isAlive(s.pid)) store.remove(s.key);
}, 3000);

let checking = false;
setInterval(async () => {
  // "Resolved the way I normally would": once the user is looking at a finished
  // agent's terminal, its button stops flashing.
  if (!settings.ackOnFocus || checking) return;
  const waiting = store.list().filter((s) => s.flash && s.state === 'done');
  if (!waiting.length) return;
  checking = true;
  try {
    for (const s of waiting) {
      if (await focus.isFront(s, projectName(s.cwd))) store.acknowledge(s.key);
    }
  } finally {
    checking = false;
  }
}, 1000);

store.on('added', (s) => debug('session +', s.key, s.cwd));
store.on('removed', (s) => debug('session -', s.key));
store.on('state', (s) => debug('state', s.key, s.state, s.detail));

startServer({
  routes: {
    'POST /hook/claude': async (body) => {
      await claude.handleHook(body.hook, body.proc);
    },
    'POST /hook/agent': (body) => hooked.handle(body),
    'POST /event': handleGenericEvent,
    'GET /sessions': async () => ({ sessions: store.list(), slots: board.slots.size, settings }),
    'GET /health': async () => ({ ok: true }),
  },
}).then(
  ({ port }) => {
    log(`listening on 127.0.0.1:${port}`);
    claude.start();
    focus.start?.();
  },
  (err) => log('could not start the event server', err),
);
