// In-memory model of every agent session we know about, independent of where
// the information came from (hooks, the Claude session registry, the generic API).
import path from 'node:path';
import { EventEmitter } from 'node:events';

/**
 * States:
 *   idle       waiting for a prompt, nothing new to look at
 *   busy       working (detail "background": the turn ended, but subagents or
 *              background commands it started are still running)
 *   attention  blocked on the user (permission prompt, question, dialog)
 *   done       finished a turn the user has not looked at yet
 *   error      the turn ended in an error
 * `flash` is true while the user has not acknowledged an attention/done/error state.
 */
export const STATES = ['idle', 'busy', 'attention', 'done', 'error'];

export function projectName(cwd) {
  if (!cwd) return '';
  const trimmed = String(cwd).replace(/[\\/]+$/, '');
  return path.win32.basename(trimmed) || trimmed;
}

export class SessionStore extends EventEmitter {
  constructor() {
    super();
    this.sessions = new Map();
    this.flashOnDone = true;
  }

  get(key) {
    return this.sessions.get(key);
  }

  /** Stable display order: oldest first, so existing buttons never shift when a new one spawns. */
  list() {
    return [...this.sessions.values()].sort((a, b) => a.startedAt - b.startedAt || (a.key < b.key ? -1 : 1));
  }

  findBySessionId(agent, sessionId) {
    if (!sessionId) return undefined;
    for (const s of this.sessions.values()) if (s.agent === agent && s.sessionId === sessionId) return s;
    return undefined;
  }

  findByPid(agent, pid) {
    if (!pid) return undefined;
    for (const s of this.sessions.values()) if (s.agent === agent && s.pid === pid) return s;
    return undefined;
  }

  /** Create the session if needed and merge metadata (never changes state on an existing session). */
  upsert(key, meta = {}) {
    let s = this.sessions.get(key);
    const now = Date.now();
    if (!s) {
      s = {
        key,
        agent: meta.agent || 'agent',
        sessionId: null,
        pid: null,
        cwd: '',
        title: '',
        state: 'idle',
        detail: '',
        flash: false,
        startedAt: meta.startedAt || now,
        stateAt: now,
      };
      this.sessions.set(key, s);
      this.applyMeta(s, meta);
      this.emit('added', s);
      this.emit('change');
      return s;
    }
    if (this.applyMeta(s, meta)) this.emit('change');
    return s;
  }

  applyMeta(s, meta) {
    let changed = false;
    for (const field of ['agent', 'sessionId', 'pid', 'cwd', 'title']) {
      const value = meta[field];
      if (value !== undefined && value !== null && value !== '' && s[field] !== value) {
        s[field] = value;
        changed = true;
      }
    }
    return changed;
  }

  /** Move a session to a new key (used when we learn its process id after the fact). */
  rekey(oldKey, newKey) {
    const s = this.sessions.get(oldKey);
    if (!s || oldKey === newKey) return s;
    const clash = this.sessions.get(newKey);
    if (clash) this.sessions.delete(newKey);
    this.sessions.delete(oldKey);
    s.key = newKey;
    this.sessions.set(newKey, s);
    this.emit('rekey', oldKey, newKey);
    this.emit('change');
    return s;
  }

  /**
   * Apply a state transition. `at` is when the transition happened (ms epoch).
   * Returns true when something visible changed.
   */
  setState(key, state, { detail = '', flash, at } = {}) {
    const s = this.sessions.get(key);
    if (!s || !STATES.includes(state)) return false;
    const wantsFlash =
      flash !== undefined ? flash : state === 'attention' || state === 'error' || (state === 'done' && this.flashOnDone);
    if (s.state === state) {
      // Same state again (e.g. a second notification for the same prompt): keep the
      // user's acknowledgement, just refresh the detail text. Only "busy" drops a
      // detail it no longer has (waiting on background work -> working again).
      if (detail !== s.detail && (detail || state === 'busy')) {
        s.detail = detail;
        this.emit('change');
        return true;
      }
      return false;
    }
    s.state = state;
    s.detail = detail;
    s.flash = Boolean(wantsFlash);
    s.stateAt = at || Date.now();
    this.emit('state', s);
    this.emit('change');
    return true;
  }

  /** The user looked at it: stop flashing. A seen "done" becomes plain idle. */
  acknowledge(key) {
    const s = this.sessions.get(key);
    if (!s) return false;
    let changed = false;
    if (s.flash) {
      s.flash = false;
      changed = true;
    }
    if (s.state === 'done') {
      s.state = 'idle';
      changed = true;
    }
    if (changed) this.emit('change');
    return changed;
  }

  remove(key) {
    const s = this.sessions.get(key);
    if (!s) return false;
    this.sessions.delete(key);
    this.emit('removed', s);
    this.emit('change');
    return true;
  }
}
