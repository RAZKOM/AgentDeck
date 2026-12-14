// Claude Code integration.
//
// Two sources feed the session store:
//   1. Hooks (documented, real time): SessionStart, UserPromptSubmit, Stop, ...
//   2. The session list Claude Code keeps for `claude agents` (pid, name, status).
//      It tells us about sessions that were already running, gives us their
//      names, and reports "waiting -> busy" the instant a prompt is answered.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { claudeDir, readJson } from './paths.js';
import { log, debug } from './log.js';
import { FOREIGN_PROCESS } from './agents.js';

export const AGENT = 'claude';
const SHELLS = /^(cmd|powershell|pwsh|bash|sh|zsh|fish|dash|env|conhost|wsl|winpty|node20|sudo|login)(\.exe)?$/i;

const sessionsDir = () => path.join(claudeDir(), 'sessions');

export function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

/** Sessions as Claude Code reports them: [{pid, sessionId, cwd, name, status, waitingFor, startedAt, statusUpdatedAt, kind}] */
export function readRegistry() {
  let files;
  try {
    files = fs.readdirSync(sessionsDir());
  } catch {
    return null; // directory missing: caller may fall back to the CLI
  }
  const out = [];
  for (const file of files) {
    if (!/^\d+\.json$/.test(file)) continue;
    const entry = readJson(path.join(sessionsDir(), file));
    if (entry && Number.isInteger(entry.pid)) out.push(entry);
  }
  return out;
}

/** Documented equivalent of readRegistry(), used when the files are not there. */
export function readRegistryFromCli() {
  return new Promise((resolve) => {
    execFile('claude', ['agents', '--json'], { timeout: 8000, windowsHide: true, shell: process.platform === 'win32' }, (err, stdout) => {
      if (err) return resolve(null);
      try {
        const list = JSON.parse(stdout);
        resolve(Array.isArray(list) ? list.filter((e) => Number.isInteger(e.pid)) : null);
      } catch {
        resolve(null);
      }
    });
  });
}

const FOREIGN = -1;
const keyFor = (pid, sessionId) => (pid ? `${AGENT}:${pid}` : `${AGENT}:${sessionId}`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Detail text of a "busy" session whose turn ended while work it started is still running. */
export const BACKGROUND = 'background';

function waitingDetail(entry) {
  return entry.waitingFor ? String(entry.waitingFor) : 'input needed';
}

export class ClaudeAdapter {
  /**
   * @param store   SessionStore
   * @param focus   focus backend (for process ancestry + "is it already in front?")
   */
  constructor({ store, focus }) {
    this.store = store;
    this.focus = focus;
    this.seen = new Map(); // pid -> last registry status signature we acted on
    this.hookAt = new Map(); // session key -> time of the last hook-driven state change
    this.timer = null;
    this.watcher = null;
    this.cliFallback = false;
    this.ackOnFocus = true;
    this.waitForBackground = true; // a turn that ends with background work running is not "done"
  }

  start() {
    this.reconcile();
    this.timer = setInterval(() => this.reconcile(), 2000);
    try {
      let debounce = null;
      this.watcher = fs.watch(sessionsDir(), () => {
        clearTimeout(debounce);
        debounce = setTimeout(() => this.reconcile(), 120);
      });
      this.watcher.on('error', () => {});
    } catch {}
  }

  stop() {
    clearInterval(this.timer);
    if (this.watcher) this.watcher.close();
  }

  // ---- registry -----------------------------------------------------------

  async reconcile() {
    let entries = readRegistry();
    if (entries === null) {
      // No registry directory. Ask the CLI instead, but not every two seconds.
      const now = Date.now();
      if (this.lastCli && now - this.lastCli < (this.cliWorks ? 15000 : 300000)) return this.reapDead();
      this.lastCli = now;
      entries = await readRegistryFromCli();
      this.cliWorks = entries !== null;
      if (entries === null) return this.reapDead();
    }
    for (const entry of entries) {
      try {
        this.applyRegistryEntry(entry);
      } catch (err) {
        log('registry entry failed', err);
      }
    }
    this.reapDead();
  }

  applyRegistryEntry(entry) {
    if (entry.kind && entry.kind !== 'interactive') return; // background workers have no window
    if (!isAlive(entry.pid)) return;
    const key = keyFor(entry.pid);
    const meta = {
      agent: AGENT,
      pid: entry.pid,
      sessionId: entry.sessionId,
      cwd: entry.cwd,
      title: entry.name,
      startedAt: entry.startedAt,
    };
    let session = this.store.get(key);
    if (!session) {
      // A hook may have created it before we knew the pid.
      const orphan = this.store.findBySessionId(AGENT, entry.sessionId);
      if (orphan && !orphan.pid) session = this.store.rekey(orphan.key, key);
    }
    const isNew = !session;
    session = this.store.upsert(key, meta);

    const signature = `${entry.status}|${entry.statusUpdatedAt || ''}|${entry.waitingFor || ''}`;
    if (this.seen.get(entry.pid) === signature) return;
    this.seen.set(entry.pid, signature);

    const at = entry.statusUpdatedAt || Date.now();
    if (isNew) {
      // First sight of a session that was already running: show where it stands,
      // but do not claim something "just finished".
      if (entry.status === 'busy') this.store.setState(key, 'busy', { at });
      else if (entry.status === 'waiting') this.store.setState(key, 'attention', { detail: waitingDetail(entry), at });
      else if (entry.status === 'shell' && this.waitForBackground) this.store.setState(key, 'busy', { detail: BACKGROUND, at });
      return;
    }
    // Ignore registry news that is older than what a hook already told us.
    if (at < (this.hookAt.get(key) || 0) - 500) return;
    const active = session.state === 'busy' || session.state === 'attention';
    if (entry.status === 'busy') {
      this.store.setState(key, 'busy', { at });
    } else if (entry.status === 'waiting') {
      this.store.setState(key, 'attention', { detail: waitingDetail(entry), at });
    } else if (entry.status === 'shell') {
      // The turn ended, but background commands it started are still running.
      if (this.waitForBackground) this.store.setState(key, 'busy', { detail: BACKGROUND, at });
      else if (active) this.finish(key, at);
    } else if (entry.status === 'idle') {
      if (active) this.finish(key, at);
    }
  }

  /** What Claude Code itself says the session is doing right now, or null when it does not say. */
  registryStatus(session) {
    if (!session || !session.pid) return null;
    const entry = readJson(path.join(sessionsDir(), `${session.pid}.json`));
    return entry && entry.pid === session.pid && typeof entry.status === 'string' ? entry.status : null;
  }

  /**
   * The main conversation stopped. That only means "done" when nothing is left
   * running: a turn that ends while subagents or background commands are still
   * going picks itself up again when they report back, and would otherwise
   * flash "done" once per subagent. Claude Code's session list tells the cases
   * apart: "idle" when the session is finished, still "busy" (subagents) or
   * "shell" (background commands) while work is outstanding.
   */
  async turnEnded(key, at) {
    const pending = (status) => status === 'busy' || status === 'shell';
    let status = this.waitForBackground ? this.registryStatus(this.store.get(key)) : null;
    if (status === 'busy') {
      // The list may simply not have caught up with the end of the turn yet.
      await sleep(400);
      if (this.hookAt.get(key) !== at) return; // something newer happened meanwhile
      status = this.registryStatus(this.store.get(key));
    }
    if (!this.store.get(key)) return;
    if (pending(status)) this.store.setState(key, 'busy', { detail: BACKGROUND, at });
    else await this.finish(key, at);
  }

  reapDead() {
    for (const session of this.store.list()) {
      if (session.agent !== AGENT || !session.pid) continue;
      if (!isAlive(session.pid)) this.forget(session.key);
    }
  }

  forget(key) {
    const session = this.store.get(key);
    if (session && session.pid) this.seen.delete(session.pid);
    this.hookAt.delete(key);
    this.store.remove(key);
  }

  /** A turn ended. Flash, unless the user is already looking at that very terminal tab. */
  async finish(key, at) {
    const session = this.store.get(key);
    if (!session) return;
    let watching = false;
    if (this.ackOnFocus && this.store.flashOnDone) {
      try {
        watching = await this.focus.isFront(session, '');
      } catch {}
    }
    if (!this.store.get(key)) return;
    if (watching) this.store.setState(key, 'idle', { at });
    else this.store.setState(key, 'done', { at });
  }

  // ---- hooks --------------------------------------------------------------

  /**
   * Work out which Claude process a hook invocation belongs to. Returns
   * FOREIGN when the hook was run by another agent that reads Claude Code's
   * settings (Devin CLI, Continue CLI, Cursor's agent, ...).
   */
  async resolvePid(hookPid, sessionId) {
    if (!hookPid) return null;
    const chain = (await this.focus.chain(hookPid)).slice(1); // drop the hook process itself
    if (!chain.length) return null;
    for (const proc of chain) {
      const entry = readJson(path.join(sessionsDir(), `${proc.pid}.json`));
      if (entry && entry.pid === proc.pid) return proc.pid; // Claude Code registers itself by pid
    }
    const named = chain.find((p) => /^claude(\.exe)?$/i.test(p.name));
    if (named) return named.pid;
    const first = chain.find((p) => !SHELLS.test(p.name));
    if (first && FOREIGN_PROCESS.test(first.name)) return FOREIGN;
    return first ? first.pid : null;
  }

  /**
   * @param hook  the JSON Claude Code passed to the hook on stdin
   * @param proc  { pid } of the hook process (it is still running while we handle this)
   */
  async handleHook(hook, proc = {}) {
    const event = hook && hook.hook_event_name;
    const sessionId = hook && hook.session_id;
    if (!event || !sessionId) return;
    debug('hook', event, sessionId, hook.notification_type || hook.source || hook.reason || '');

    let session = this.store.findBySessionId(AGENT, sessionId);
    if (!session) {
      const pid = await this.resolvePid(proc.pid, sessionId);
      if (pid === FOREIGN) {
        debug('hook from another agent ignored', event);
        return;
      }
      // /clear and /resume keep the process but start a new session id: same button.
      session = this.store.findByPid(AGENT, pid) || this.store.findBySessionId(AGENT, sessionId);
      if (event === 'SessionEnd' && !session) return;
      if (!session && pid) {
        const entry = readJson(path.join(sessionsDir(), `${pid}.json`));
        if (entry && entry.kind && entry.kind !== 'interactive') return;
      }
      const key = session ? session.key : keyFor(pid, sessionId);
      session = this.store.upsert(key, { agent: AGENT, pid, sessionId, cwd: hook.cwd, title: hook.session_title });
    } else {
      this.store.upsert(session.key, { cwd: session.cwd ? undefined : hook.cwd, title: hook.session_title });
    }
    const key = session.key;
    const now = Date.now();
    const mark = () => this.hookAt.set(key, now);

    switch (event) {
      case 'SessionStart':
        break;
      case 'UserPromptSubmit':
      case 'PreToolUse':
      case 'PostToolUse':
      case 'PostToolUseFailure':
      case 'PermissionDenied':
      case 'PreCompact':
        // Tool calls made by background subagents say nothing about whether the
        // main conversation is waiting on the user.
        if (hook.agent_id && event !== 'UserPromptSubmit') break;
        mark();
        this.store.setState(key, 'busy', { at: now });
        break;
      case 'Notification': {
        const type = hook.notification_type || '';
        if (/^(permission_prompt|elicitation_dialog|elicitation_url_dialog|agent_needs_input)$/.test(type)) {
          mark();
          const detail = type === 'permission_prompt' ? 'permission prompt' : 'input needed';
          this.store.setState(key, 'attention', { detail, at: now });
        } else if (type === 'idle_prompt') {
          if (session.state === 'busy') {
            mark();
            await this.turnEnded(key, now);
          }
        }
        break;
      }
      case 'Stop':
        mark();
        await this.turnEnded(key, now);
        break;
      case 'StopFailure':
        mark();
        this.store.setState(key, 'error', { detail: String(hook.error || 'error'), at: now });
        break;
      case 'SessionEnd':
        // On /clear and /resume the same process carries on under a new session id.
        if (hook.reason === 'clear' || hook.reason === 'resume') break;
        this.forget(key);
        break;
      default:
        break;
    }
  }
}
