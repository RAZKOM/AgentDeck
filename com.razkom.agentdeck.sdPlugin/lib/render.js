// Key images, drawn as plain SVG. Stream Deck renders these with Qt's SVG
// engine, so we stick to basic shapes and text (no CSS, filters or clip paths).

const SIZE = 144;
const FONT = 'Arial, Helvetica, sans-serif';

const PALETTE = {
  idle: { bg: '#16181d', band: '#2b303b', fg: '#c9ced8', sub: '#8a919e', label: 'IDLE', labelFg: '#aab1be' },
  busy: { bg: '#0f1f3a', band: '#2f6fde', fg: '#ffffff', sub: '#a9c1ee', label: 'WORKING', labelFg: '#ffffff' },
  attention: { bg: '#3a2900', band: '#ffb020', fg: '#ffffff', sub: '#f1d59a', label: 'NEEDS YOU', labelFg: '#1d1400' },
  done: { bg: '#0d2a18', band: '#22c55e', fg: '#ffffff', sub: '#a7e3bd', label: 'DONE', labelFg: '#06200f' },
  error: { bg: '#3a0d0d', band: '#ef4444', fg: '#ffffff', sub: '#f1b0b0', label: 'ERROR', labelFg: '#ffffff' },
};
// Colours for the bright half of a flash cycle.
const FLASH_ON = {
  attention: { bg: '#ffb020', fg: '#1d1400', sub: '#4a3500', band: '#1d1400', labelFg: '#ffb020' },
  done: { bg: '#22c55e', fg: '#06200f', sub: '#0f4a25', band: '#06200f', labelFg: '#22c55e' },
  error: { bg: '#ef4444', fg: '#ffffff', sub: '#ffe0e0', band: '#3a0d0d', labelFg: '#ffffff' },
};

const esc = (text) =>
  String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]);

// Rough advance width of a glyph relative to the font size (Arial-ish).
function glyphWidth(ch) {
  if (/[ilI.,:;'|!]/.test(ch)) return 0.3;
  if (/[fjrt()\[\]\- ]/.test(ch)) return 0.36;
  if (/[mwMW@]/.test(ch)) return 0.88;
  if (/[A-Z#&%]/.test(ch)) return 0.7;
  if (ch.charCodeAt(0) > 0x2e7f) return 1.0;
  return 0.57;
}
const textWidth = (text, size) => [...text].reduce((sum, ch) => sum + glyphWidth(ch), 0) * size;

function truncate(text, size, maxWidth) {
  if (textWidth(text, size) <= maxWidth) return text;
  const chars = [...text];
  while (chars.length > 1 && textWidth(chars.join('') + '…', size) > maxWidth) chars.pop();
  return chars.join('').trimEnd() + '…';
}

/** Largest font size in [min, max] at which `text` fits, plus the (possibly truncated) text. */
function fit(text, maxWidth, max, min) {
  for (let size = max; size >= min; size -= 1) {
    if (textWidth(text, size) <= maxWidth) return { size, text };
  }
  return { size: min, text: truncate(text, min, maxWidth) };
}

function wrap(text, size, maxWidth, maxLines) {
  const words = String(text).split(/\s+/).filter(Boolean);
  const lines = [];
  let line = '';
  while (words.length) {
    const word = words[0];
    const candidate = line ? `${line} ${word}` : word;
    if (textWidth(candidate, size) <= maxWidth) {
      line = candidate;
      words.shift();
    } else if (!line) {
      // A single word wider than the key: hard-truncate it.
      lines.push(truncate(word, size, maxWidth));
      words.shift();
    } else {
      lines.push(line);
      line = '';
    }
    if (lines.length === maxLines) break;
  }
  if (line && lines.length < maxLines) lines.push(line);
  if (words.length && lines.length) {
    const last = lines.length - 1;
    lines[last] = truncate(`${lines[last]} ${words.join(' ')}`, size, maxWidth);
  }
  return lines;
}

const svg = (body) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}">${body}</svg>`;

export const toDataUri = (markup) => `data:image/svg+xml;base64,${Buffer.from(markup, 'utf8').toString('base64')}`;

function text(x, y, size, fill, content, { weight = 'normal', anchor = 'middle' } = {}) {
  return `<text x="${x}" y="${y}" font-family="${FONT}" font-size="${size}" font-weight="${weight}" fill="${fill}" text-anchor="${anchor}">${esc(content)}</text>`;
}

/** Strip the project name from the front of a session title so the key does not say it twice. */
function subtitleFor(session, project) {
  let title = (session.title || '').trim();
  if (!title) return '';
  if (project && title.toLowerCase().startsWith(project.toLowerCase())) {
    const rest = title.slice(project.length).replace(/^[\s:\u2013\u2014\-|/]+/, '');
    if (rest) title = rest;
  }
  return title === project ? '' : title;
}

/**
 * @param session  session object from the store
 * @param opts.project     label for the top line
 * @param opts.flashOn     true during the bright half of the flash cycle
 * @param opts.frame       animation frame counter (busy dots)
 * @param opts.badge       optional "+N" count shown in the corner (single-slot overflow)
 */
export function renderSession(session, { project, flashOn = false, frame = 0, badge = '' } = {}) {
  const base = PALETTE[session.state] || PALETTE.idle;
  const c = session.flash && flashOn && FLASH_ON[session.state] ? { ...base, ...FLASH_ON[session.state] } : base;
  const name = project || session.agent || 'agent';
  const head = fit(name, 128, 27, 19);
  const sub = wrap(subtitleFor(session, name), 17, 130, 2);

  // The turn is over but subagents or background commands are still running:
  // same colour as working, without the moving dots.
  const background = session.state === 'busy' && session.detail === 'background';
  let label = base.label;
  if (background) label = 'BACKGROUND';
  else if (session.state === 'attention' && /permission/i.test(session.detail)) label = 'PERMISSION';
  else if (session.state === 'attention' && /question|input|dialog/i.test(session.detail)) label = 'QUESTION';

  let body = `<rect width="${SIZE}" height="${SIZE}" rx="18" fill="${c.bg}"/>`;
  // Agent tag (top-left) and optional overflow badge (top-right).
  body += text(10, 19, 13, c.sub, (session.agent || '').toUpperCase(), { anchor: 'start', weight: 'bold' });
  if (badge) body += text(134, 19, 14, c.sub, badge, { anchor: 'end', weight: 'bold' });
  const headY = sub.length === 2 ? 48 : sub.length === 1 ? 56 : 68;
  body += text(72, headY, head.size, c.fg, head.text, { weight: 'bold' });
  sub.forEach((line, i) => {
    body += text(72, headY + 22 + i * 20, 17, c.sub, line);
  });
  // Status band.
  body += `<rect x="0" y="110" width="${SIZE}" height="34" fill="${c.band}"/>`;
  if (session.state === 'busy' && !background) {
    body += text(60, 133, 15, c.labelFg, label, { weight: 'bold' });
    for (let i = 0; i < 3; i++) {
      const lit = frame % 3 === i;
      body += `<circle cx="${108 + i * 11}" cy="128" r="${lit ? 4 : 3}" fill="${c.labelFg}" fill-opacity="${lit ? 1 : 0.35}"/>`;
    }
  } else {
    body += text(72, 133, 15, c.labelFg, label, { weight: 'bold' });
  }
  return svg(body);
}

/** The key that pages through sessions when there are more sessions than slots. */
export function renderPager({ hidden, attention = 0, flashOn = false, page = 0, pages = 1 }) {
  const hot = attention > 0;
  const bright = hot && flashOn;
  const bg = bright ? '#ffb020' : hot ? '#3a2900' : '#16181d';
  const fg = bright ? '#1d1400' : '#ffffff';
  const sub = bright ? '#4a3500' : hot ? '#f1d59a' : '#8a919e';
  let body = `<rect width="${SIZE}" height="${SIZE}" rx="18" fill="${bg}"/>`;
  body += text(72, 70, 46, fg, `+${hidden}`, { weight: 'bold' });
  body += text(72, 96, 17, sub, hot ? `${attention} need${attention === 1 ? 's' : ''} you` : 'more agents');
  body += text(72, 130, 14, sub, `page ${page + 1}/${pages}  ▶`, { weight: 'bold' });
  return svg(body);
}

/** A slot with no session in it. `style`: 'outline' (faint placeholder) or 'blank'. */
export function renderEmpty(style = 'outline') {
  if (style === 'blank') return svg(`<rect width="${SIZE}" height="${SIZE}" fill="#000000"/>`);
  return svg(
    `<rect width="${SIZE}" height="${SIZE}" fill="#000000"/>` +
      `<rect x="14" y="14" width="116" height="116" rx="16" fill="none" stroke="#1e2026" stroke-width="3" stroke-dasharray="8 9"/>`,
  );
}

export const _test = { wrap, fit, truncate, textWidth, subtitleFor };
