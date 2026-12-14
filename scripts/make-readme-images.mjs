#!/usr/bin/env node
// Builds the images used in the README (docs/demo.svg and docs/states.svg) from
// the plugin's own code: a scripted session timeline is run through the real
// session store, slot layout and key renderer, and the frames are stitched into
// an animated SVG. Nothing here is hand-drawn, so the pictures cannot drift from
// what the keys really look like.
//
//   node scripts/make-readme-images.mjs            write docs/*.svg
//   node scripts/make-readme-images.mjs --still 20 also write docs/still.svg frozen at step 20
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SessionStore, projectName } from '../com.razkom.agentdeck.sdPlugin/lib/sessions.js';
import { layoutDevice } from '../com.razkom.agentdeck.sdPlugin/lib/board.js';
import { renderSession, renderPager, renderEmpty } from '../com.razkom.agentdeck.sdPlugin/lib/render.js';

const DOCS = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), 'docs');
const inner = (markup) => markup.replace(/^<svg[^>]*>/, '').replace(/<\/svg>$/, '');
const FONT = 'Arial, Helvetica, sans-serif';

// ---- the deck ---------------------------------------------------------------------
const COLS = 5;
const ROWS = 3;
const KEY = 120;
const GAP = 22;
const PAD = 34;
const DECK_W = PAD * 2 + COLS * KEY + (COLS - 1) * GAP;
const DECK_H = PAD * 2 + ROWS * KEY + (ROWS - 1) * GAP;
const MARGIN = 22;
const WIDTH = DECK_W + MARGIN * 2;
const HEIGHT = DECK_H + MARGIN * 2 + 58;
const keyX = (col) => MARGIN + PAD + col * (KEY + GAP);
const keyY = (row) => MARGIN + PAD + row * (KEY + GAP);

// Keys the "user" already had on this deck; everything else is free for agents.
const tile = (glyph) => `<rect width="144" height="144" fill="#23262d"/>${glyph}`;
const USER_KEYS = {
  '0,0': tile('<path d="M54 44 L102 72 L54 100 Z" fill="#7dd3fc"/>'),
  '1,0': tile('<rect x="48" y="48" width="48" height="48" rx="6" fill="#f87171"/>'),
  '0,1': tile('<circle cx="72" cy="62" r="18" fill="#c4b5fd"/><rect x="66" y="80" width="12" height="26" rx="4" fill="#c4b5fd"/>'),
  '4,1': tile('<rect x="42" y="78" width="14" height="24" rx="3" fill="#86efac"/><rect x="65" y="60" width="14" height="42" rx="3" fill="#86efac"/><rect x="88" y="42" width="14" height="60" rx="3" fill="#86efac"/>'),
  '0,2': tile('<path d="M38 56 h26 l8 10 h34 v40 h-68 Z" fill="#fcd34d"/>'),
  '1,2': tile('<circle cx="72" cy="72" r="28" fill="none" stroke="#f9a8d4" stroke-width="10"/><circle cx="72" cy="72" r="8" fill="#f9a8d4"/>'),
  '2,2': tile('<rect x="40" y="48" width="64" height="44" rx="6" fill="none" stroke="#93c5fd" stroke-width="8"/><rect x="58" y="98" width="28" height="8" rx="3" fill="#93c5fd"/>'),
  '3,2': tile('<path d="M44 96 L72 44 L100 96 Z" fill="none" stroke="#fdba74" stroke-width="9" stroke-linejoin="round"/>'),
  '4,2': tile('<rect x="42" y="50" width="60" height="10" rx="5" fill="#a5b4fc"/><rect x="42" y="68" width="60" height="10" rx="5" fill="#a5b4fc"/><rect x="42" y="86" width="60" height="10" rx="5" fill="#a5b4fc"/>'),
};
const SLOTS = [];
for (let row = 0; row < ROWS; row++) for (let col = 0; col < COLS; col++) if (!USER_KEYS[`${col},${row}`]) SLOTS.push({ col, row });

// ---- the story ----------------------------------------------------------------------
const STEP = 0.25; // seconds; one flash half-cycle at the default 2 Hz
const STEPS = 56;
const at = (seconds) => Math.round(seconds / STEP);
const API = 'claude:1';
const WEB = 'claude:2';
const DOCSITE = 'claude:3';
const EVENTS = [
  [0, (s) => { s.upsert(API, { agent: 'claude', cwd: '/work/api', title: 'Add rate limiting', startedAt: 1 }); s.setState(API, 'busy'); }],
  [1.5, (s) => s.upsert(WEB, { agent: 'claude', cwd: '/work/web-app', title: 'Fix the login redirect', startedAt: 2 })],
  [2.5, (s) => s.setState(WEB, 'busy')],
  [4.5, (s) => s.setState(API, 'attention', { detail: 'permission prompt' })],
  [7.5, (s) => s.acknowledge(API), { press: API }],
  [8.25, (s) => s.setState(API, 'busy')],
  [9, (s) => s.setState(WEB, 'done')],
  [11.5, (s) => s.acknowledge(WEB)],
  [12, (s) => { s.upsert(DOCSITE, { agent: 'claude', cwd: '/work/docs', title: 'Update the install guide', startedAt: 3 }); s.setState(DOCSITE, 'busy'); }],
  [13, (s) => s.remove(WEB)],
  [13.5, (s) => s.remove(DOCSITE)],
];
const CAPTIONS = [
  [0, 'A Claude Code session is working. It has a key of its own.'],
  [1.5, 'A second session starts and appears on the next free key.'],
  [4.5, 'One of them needs permission: its key flashes until you deal with it.'],
  [7.5, 'Press the key and that terminal comes to the front.'],
  [9, 'The other one has finished its turn.'],
  [11.5, 'Once you have seen it, the key settles. New sessions keep filling free keys.'],
  [13, 'Sessions that end hand their key back.'],
];

function simulate() {
  const store = new SessionStore();
  const view = { page: 0, placement: new Map() };
  const frames = []; // per step: { keys: [markup per slot], caption, pressed: slot index or -1 }
  let caption = '';
  for (let step = 0; step < STEPS; step++) {
    let pressedKey = null;
    for (const [time, apply, extra] of EVENTS) {
      if (at(time) !== step) continue;
      apply(store);
      if (extra && extra.press) pressedKey = extra.press;
    }
    for (const [time, text] of CAPTIONS) if (at(time) === step) caption = text;
    const cells = layoutDevice(SLOTS, store.list(), view);
    const flashOn = step % 2 === 1;
    const frame = Math.floor(step / 2);
    let pressed = -1;
    const keys = cells.map((cell, i) => {
      if (cell.kind === 'session') {
        if (cell.session.key === pressedKey) pressed = i;
        return inner(renderSession(cell.session, { project: projectName(cell.session.cwd), flashOn, frame }));
      }
      if (cell.kind === 'pager') return inner(renderPager({ ...cell, flashOn }));
      return inner(renderEmpty('outline'));
    });
    frames.push({ keys, caption, pressed });
  }
  // Show the press ring for three steps.
  const presses = frames.map((f, i) => [i, f.pressed]).filter(([, slot]) => slot >= 0);
  for (const [i, slot] of presses) for (let k = 1; k <= 2 && i + k < STEPS; k++) frames[i + k].pressed = slot;
  return frames;
}

/** Wrap `content` so it is only visible during the steps listed in `visible` (array of booleans). */
function timed(content, visible, still) {
  if (still !== null) return visible[still] ? content : '';
  if (visible.every(Boolean)) return content;
  const values = [];
  const times = [];
  visible.forEach((on, step) => {
    const value = on ? '1' : '0';
    if (values[values.length - 1] !== value) {
      values.push(value);
      times.push((step / STEPS).toFixed(4).replace(/\.?0+$/, '') || '0');
    }
  });
  return `<g opacity="0">${content}<animate attributeName="opacity" calcMode="discrete" dur="${STEPS * STEP}s" repeatCount="indefinite" values="${values.join(';')}" keyTimes="${times.join(';')}"/></g>`;
}

function demo(still = null) {
  const frames = simulate();
  const scale = KEY / 144;
  let body = `<defs><clipPath id="key"><rect width="144" height="144" rx="20"/></clipPath></defs>`;
  // Deck body.
  body += `<rect x="${MARGIN}" y="${MARGIN}" width="${DECK_W}" height="${DECK_H}" rx="34" fill="#0b0c0f" stroke="#2a2d35" stroke-width="2"/>`;
  for (const [pos, markup] of Object.entries(USER_KEYS)) {
    const [col, row] = pos.split(',').map(Number);
    body += `<g transform="translate(${keyX(col)} ${keyY(row)}) scale(${scale})" clip-path="url(#key)">${markup}</g>`;
  }
  SLOTS.forEach((slot, i) => {
    const unique = [...new Set(frames.map((f) => f.keys[i]))];
    body += `<g transform="translate(${keyX(slot.col)} ${keyY(slot.row)}) scale(${scale})" clip-path="url(#key)">`;
    body += `<rect width="144" height="144" fill="#000000"/>`;
    for (const markup of unique) body += timed(markup, frames.map((f) => f.keys[i] === markup), still);
    body += `</g>`;
    const ring = `<rect x="${keyX(slot.col) - 5}" y="${keyY(slot.row) - 5}" width="${KEY + 10}" height="${KEY + 10}" rx="21" fill="none" stroke="#ffffff" stroke-width="4"/>`;
    if (frames.some((f) => f.pressed === i)) body += timed(ring, frames.map((f) => f.pressed === i), still);
  });
  // Caption under the deck. A pill keeps it readable on light and dark pages.
  const captionY = MARGIN + DECK_H + 18;
  body += `<rect x="${MARGIN}" y="${captionY}" width="${DECK_W}" height="36" rx="18" fill="#16181d"/>`;
  for (const text of [...new Set(frames.map((f) => f.caption))]) {
    const label = `<text x="${WIDTH / 2}" y="${captionY + 24}" font-family="${FONT}" font-size="16" fill="#d7dbe3" text-anchor="middle">${text}</text>`;
    body += timed(label, frames.map((f) => f.caption === text), still);
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}" role="img" aria-label="A Stream Deck where free keys show running agent sessions: one working, one flashing for permission, one finished">${body}</svg>`;
}

function states() {
  const session = (o) => ({ agent: 'claude', title: '', state: 'idle', detail: '', flash: false, ...o });
  const items = [
    ['Idle', renderSession(session({ title: 'Add rate limiting' }), { project: 'api' })],
    ['Working', renderSession(session({ state: 'busy', title: 'Add rate limiting' }), { project: 'api', frame: 1 })],
    ['Needs permission', renderSession(session({ state: 'attention', detail: 'permission prompt', flash: true, title: 'Add rate limiting' }), { project: 'api', flashOn: true })],
    ['Asked a question', renderSession(session({ state: 'attention', detail: 'input needed', flash: true, title: 'Add rate limiting' }), { project: 'api', flashOn: true })],
    ['Finished', renderSession(session({ state: 'done', flash: true, title: 'Add rate limiting' }), { project: 'api', flashOn: true })],
    ['Error', renderSession(session({ state: 'error', flash: true, title: 'Add rate limiting' }), { project: 'api', flashOn: true })],
    ['More than fit', renderPager({ hidden: 3, attention: 0, page: 0, pages: 2 })],
    ['Empty slot', renderEmpty('outline')],
  ];
  const size = 100;
  const gap = 14;
  const width = items.length * size + (items.length - 1) * gap;
  let body = `<defs><clipPath id="key"><rect width="144" height="144" rx="20"/></clipPath></defs>`;
  items.forEach(([label, markup], i) => {
    const x = i * (size + gap);
    body += `<g transform="translate(${x} 0) scale(${size / 144})" clip-path="url(#key)">${inner(markup)}</g>`;
    body += `<text x="${x + size / 2}" y="${size + 20}" font-family="${FONT}" font-size="12.5" fill="#8b949e" text-anchor="middle">${label}</text>`;
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${size + 30}" viewBox="0 0 ${width} ${size + 30}" role="img" aria-label="The looks a key can have: idle, working, needs permission, asked a question, finished, error, more sessions than keys, empty slot">${body}</svg>`;
}

fs.mkdirSync(DOCS, { recursive: true });
fs.writeFileSync(path.join(DOCS, 'demo.svg'), demo());
fs.writeFileSync(path.join(DOCS, 'states.svg'), states());
console.log(`wrote docs/demo.svg (${Math.round(fs.statSync(path.join(DOCS, 'demo.svg')).size / 1024)} KB), docs/states.svg`);
const stillAt = process.argv.indexOf('--still');
if (stillAt > 0) {
  const out = process.argv[stillAt + 2] || path.join(DOCS, 'still.svg');
  fs.writeFileSync(out, demo(Number(process.argv[stillAt + 1])));
  console.log(`wrote ${out}`);
}
