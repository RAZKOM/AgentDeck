// Agents other than Claude Code (Codex, Copilot CLI, Gemini CLI, ...).
//
// They report only through hooks: bin/hook.js maps each agent's events to a
// key state before it calls us. Unlike Claude Code they keep no session list we
// can read, so a session appears with its first hook, changes with each hook,
// and goes away when its process exits.
import { agentSpec } from './agents.js';
import { isAlive } from './claude.js';
import { debug } from './log.js';

export const SHELLS = /^(cmd|powershell|pwsh|bash|sh|zsh|fish|dash|env|conhost|wsl|winpty|sudo|login)(\.exe)?$/i;

const HOOK_STATES = ['start', 'busy', 'attention', 'done', 'idle', 'error', 'end'];
/** How long a process may outlive its session's end event before we take it to have started another. */
const END_GRACE_MS = 5000;

export class HookedAgents {
  constructor({ store, focus }) {
    this.store = store;
    this.focus = focus;
    this.ackOnFocus = true;
    // Sessions that ended recently. A background hook that arrives after the
    // end event must not bring the key back.
    this.ended = new Map(); // `${agent}:${sessionId}` -> time
  }

  /**
   * The agent's own process: walk up from the hook to the first process with
   * the agent's name, or else the nearest one that is not a shell. Several
   * agents start from a Node.js launcher that runs a native binary; the binary
   * is the nearer of the two, and both share the terminal window.
   */
  async resolvePid(agent, hookPid) {
    if (!hookPid) return null;
    const chain = (await this.focus.chain(hookPid)).slice(1); // drop the hook process itself
    const spec = agentSpec(agent);
    let i = spec?.process ? chain.findIndex((p) => spec.process.test(p.name)) : -1;
    if (i < 0) i = chain.findIndex((p) => !SHELLS.test(p.name));
    if (i < 0) return null;
    // Gemini CLI runs in a child of its own launcher, and may replace that child mid-session.
    if (spec?.stableParent) while (i + 1 < chain.length && chain[i + 1].name.toLowerCase() === chain[i].name.toLowerCase()) i++;
    return chain[i].pid;
  }

  /**
   * @param body  {agent, event, state, sessionId, cwd, title, detail, proc}, from bin/hook.js
   */
  async handle(body = {}) {
    const agent = String(body.agent || '');
    const state = String(body.state || '');
    if (!agentSpec(agent) || !HOOK_STATES.includes(state)) return { ok: false, error: 'unknown agent or state' };
    const sessionId = body.sessionId ? String(body.sessionId).slice(0, 120) : null;
    debug('hook', agent, body.event || '', state, sessionId || '');
    if (sessionId && this.ended.has(`${agent}:${sessionId}`)) return { ok: true };

    let session = this.store.findBySessionId(agent, sessionId);
    if (!session) {
      const pid = await this.resolvePid(agent, body.proc?.pid);
      // A new session id in the same process (/new, /clear) keeps its key.
      session = this.store.findByPid(agent, pid);
      if (!pid && !sessionId && !session) return { ok: false, error: 'cannot identify the session' };
      if (state === 'end' && !session) return { ok: true };
      // The end of a session that this process has already left behind (Copilot
      // CLI runs its /clear end hook in the background, after the next prompt).
      if (state === 'end' && sessionId && session.sessionId && session.sessionId !== sessionId) {
        this.rememberEnded(`${agent}:${sessionId}`);
        return { ok: true };
      }
      const key = session ? session.key : `${agent}:${pid || sessionId}`;
      session = this.store.upsert(key, { agent, pid, sessionId, cwd: body.cwd, title: body.title });
    } else {
      this.store.upsert(session.key, { cwd: session.cwd ? undefined : body.cwd, title: body.title });
    }
    const key = session.key;
    const detail = body.detail ? String(body.detail).slice(0, 80) : '';

    if (state === 'end') {
      if (sessionId) this.rememberEnded(`${agent}:${sessionId}`);
      this.endWhenGone(key);
    } else if (state === 'done') {
      // A turn that failed stays red until the next prompt, even if a stop event follows.
      if (session.state !== 'error') await this.finish(key);
    } else if (state !== 'start') this.store.setState(key, state, { detail });
    return { ok: true };
  }

  /**
   * The session ended. Its key goes as soon as the process exits. Some agents
   * also end a session on /clear and carry on in the same process under a new
   * session id: then the process is still there after a few seconds, and the
   * key stays (idle) for the next session.
   */
  endWhenGone(key) {
    const session = this.store.get(key);
    if (!session) return;
    if (!session.pid || !isAlive(session.pid)) {
      this.store.remove(key);
      return;
    }
    this.store.setState(key, 'idle');
    const pid = session.pid;
    const started = Date.now();
    const timer = setInterval(() => {
      const current = this.store.get(key);
      if (!current || current.pid !== pid) clearInterval(timer);
      else if (!isAlive(pid)) {
        clearInterval(timer);
        this.store.remove(key);
      } else if (Date.now() - started > END_GRACE_MS) clearInterval(timer);
    }, 150);
    timer.unref?.();
  }

  rememberEnded(id) {
    const now = Date.now();
    this.ended.set(id, now);
    for (const [k, at] of this.ended) if (now - at > 10 * 60 * 1000) this.ended.delete(k);
  }

  /** A turn ended. Flash, unless the user is already looking at that terminal. */
  async finish(key) {
    const session = this.store.get(key);
    if (!session) return;
    let watching = false;
    if (this.ackOnFocus && this.store.flashOnDone) {
      try {
        watching = await this.focus.isFront(session, '');
      } catch {}
    }
    if (!this.store.get(key)) return;
    this.store.setState(key, watching ? 'idle' : 'done');
  }
}
