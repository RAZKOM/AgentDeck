// Decides which session is shown on which visible slot key, and keeps the
// keys painted (including flashing).
import { renderSession, renderPager, renderEmpty, toDataUri } from './render.js';
import { projectName } from './sessions.js';
import { debug } from './log.js';

const byPosition = (a, b) => a.row - b.row || a.col - b.col;

/**
 * Pure layout step for one device.
 * @param slots     visible slots, already sorted in reading order
 * @param sessions  sessions in stable display order
 * @param view      per-device memory: { page, placement: Map<sessionKey, slotIndex> }
 * @returns cells aligned with `slots`: {kind:'session'|'pager'|'empty', ...}
 */
export function layoutDevice(slots, sessions, view) {
  const n = slots.length;
  const cells = slots.map(() => ({ kind: 'empty' }));
  if (!n) return cells;
  const needsUser = (s) => s.flash;

  if (sessions.length <= n) {
    // Everything fits: each session keeps its key for as long as it lives.
    view.page = 0;
    const alive = new Set(sessions.map((s) => s.key));
    const taken = new Set();
    for (const [key, index] of [...view.placement]) {
      if (!alive.has(key) || index >= n || taken.has(index)) view.placement.delete(key);
      else taken.add(index);
    }
    for (const s of sessions) {
      if (view.placement.has(s.key)) continue;
      let index = 0;
      while (taken.has(index)) index++;
      taken.add(index);
      view.placement.set(s.key, index);
    }
    for (const s of sessions) cells[view.placement.get(s.key)] = { kind: 'session', session: s };
    return cells;
  }

  view.placement.clear();
  if (n === 1) {
    // One key for many sessions: show whichever most needs the user.
    const top = [...sessions].sort((a, b) => Number(needsUser(b)) - Number(needsUser(a)) || b.stateAt - a.stateAt)[0];
    cells[0] = { kind: 'session', session: top, badge: `+${sessions.length - 1}` };
    return cells;
  }

  // More sessions than keys: the last key becomes a pager.
  const perPage = n - 1;
  const pages = Math.ceil(sessions.length / perPage);
  view.page = ((view.page % pages) + pages) % pages;
  const start = view.page * perPage;
  const shown = sessions.slice(start, start + perPage);
  shown.forEach((s, i) => {
    cells[i] = { kind: 'session', session: s };
  });
  const hidden = sessions.filter((s) => !shown.includes(s));
  const firstHot = sessions.findIndex((s) => needsUser(s) && !shown.includes(s));
  cells[n - 1] = {
    kind: 'pager',
    hidden: hidden.length,
    attention: hidden.filter(needsUser).length,
    page: view.page,
    pages,
    jumpTo: firstHot >= 0 ? Math.floor(firstHot / perPage) : (view.page + 1) % pages,
  };
  return cells;
}

export class Board {
  /**
   * @param sd       StreamDeck connection (setImage/showAlert)
   * @param store    SessionStore
   * @param onPress  async (session) => boolean, brings the session's window forward
   */
  constructor({ sd, store, onPress }) {
    this.sd = sd;
    this.store = store;
    this.onPress = onPress;
    this.slots = new Map(); // context -> { context, device, col, row }
    this.views = new Map(); // device -> { page, placement }
    this.cells = new Map(); // context -> cell currently shown
    this.painted = new Map(); // context -> last image sent
    this.options = { flashHz: 2, animateBusy: true, emptyStyle: 'outline' };
    this.flashOn = false;
    this.frame = 0;
    this.timer = null;
    this.pending = null;
    store.on('change', () => this.schedule());
  }

  setOptions(options) {
    Object.assign(this.options, options);
    this.painted.clear();
    this.stopTimer();
    this.schedule();
  }

  slotAppeared({ context, device, col, row }) {
    this.slots.set(context, { context, device, col, row });
    this.painted.delete(context);
    this.schedule();
  }

  slotDisappeared(context) {
    this.slots.delete(context);
    this.cells.delete(context);
    this.painted.delete(context);
    this.schedule();
  }

  view(device) {
    let v = this.views.get(device);
    if (!v) this.views.set(device, (v = { page: 0, placement: new Map() }));
    return v;
  }

  /** Coalesce bursts of changes into one repaint. */
  schedule() {
    if (this.pending) return;
    this.pending = setTimeout(() => {
      this.pending = null;
      this.paint();
    }, 15);
  }

  paint() {
    const sessions = this.store.list();
    const byDevice = new Map();
    for (const slot of this.slots.values()) {
      if (!byDevice.has(slot.device)) byDevice.set(slot.device, []);
      byDevice.get(slot.device).push(slot);
    }
    let animating = false;
    for (const [device, slots] of byDevice) {
      slots.sort(byPosition);
      const cells = layoutDevice(slots, sessions, this.view(device));
      slots.forEach((slot, i) => {
        const cell = cells[i];
        this.cells.set(slot.context, cell);
        let markup;
        if (cell.kind === 'session') {
          const s = cell.session;
          if (s.flash || (s.state === 'busy' && s.detail !== 'background' && this.options.animateBusy)) animating = true;
          markup = renderSession(s, {
            project: projectName(s.cwd) || s.title || s.agent,
            flashOn: this.flashOn,
            frame: this.options.animateBusy ? this.frame : 0,
            badge: cell.badge,
          });
        } else if (cell.kind === 'pager') {
          if (cell.attention) animating = true;
          markup = renderPager({ ...cell, flashOn: this.flashOn });
        } else {
          markup = renderEmpty(this.options.emptyStyle);
        }
        if (this.painted.get(slot.context) !== markup) {
          this.painted.set(slot.context, markup);
          this.sd.setImage(slot.context, toDataUri(markup));
        }
      });
    }
    if (animating) this.startTimer();
    else this.stopTimer();
  }

  startTimer() {
    if (this.timer) return;
    const hz = Math.min(Math.max(Number(this.options.flashHz) || 2, 0.5), 5);
    this.timer = setInterval(() => {
      this.flashOn = !this.flashOn;
      if (this.flashOn) this.frame++;
      this.paint();
    }, Math.round(1000 / (hz * 2)));
  }

  stopTimer() {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
    this.flashOn = false;
  }

  async keyDown(context) {
    const slot = this.slots.get(context);
    const cell = this.cells.get(context);
    if (!slot || !cell) return;
    if (cell.kind === 'pager') {
      this.view(slot.device).page = cell.jumpTo;
      this.schedule();
      return;
    }
    if (cell.kind !== 'session') return;
    const session = cell.session;
    this.store.acknowledge(session.key);
    let ok = false;
    try {
      ok = await this.onPress(session);
    } catch (err) {
      debug('focus failed', err);
    }
    if (!ok) this.sd.showAlert(context);
  }
}
