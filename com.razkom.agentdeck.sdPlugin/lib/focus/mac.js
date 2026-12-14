// macOS: window focusing through `ps` and AppleScript.
// NOTE: written against the documented AppleScript dictionaries of Terminal and
// iTerm2 but not yet exercised on a real Mac. See README ("Platform support").
import { execFile } from 'node:child_process';
import { debug } from '../log.js';

const run = (file, args, timeout = 4000) =>
  new Promise((resolve) => {
    execFile(file, args, { timeout }, (err, stdout) => resolve(err ? null : String(stdout)));
  });

const osa = (script) => run('/usr/bin/osascript', ['-e', script]);

export class MacFocus {
  async chain(pid) {
    const out = await run('/bin/ps', ['-axo', 'pid=,ppid=,comm=']);
    if (!out) return [];
    const table = new Map();
    for (const line of out.split('\n')) {
      const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
      if (m) table.set(Number(m[1]), { pid: Number(m[1]), parent: Number(m[2]), name: m[3].trim() });
    }
    const chain = [];
    const seen = new Set();
    let cur = Number(pid);
    while (cur > 1 && table.has(cur) && !seen.has(cur) && chain.length < 16) {
      seen.add(cur);
      const p = table.get(cur);
      chain.push({ pid: p.pid, name: p.name.split('/').pop() });
      cur = p.parent;
    }
    return chain;
  }

  async focus(session) {
    if (!session.pid) return false;
    const chain = await this.chain(session.pid);
    const tty = ((await run('/bin/ps', ['-o', 'tty=', '-p', String(session.pid)])) || '').trim();
    const dev = tty && tty !== '??' ? `/dev/${tty}` : '';
    const names = chain.map((p) => p.name);
    debug('mac focus', session.key, names, dev);

    if (dev && names.includes('Terminal')) {
      const ok = await osa(`tell application "Terminal"
  repeat with w in windows
    repeat with t in tabs of w
      if tty of t is "${dev}" then
        set selected of t to true
        set index of w to 1
        activate
        return "ok"
      end if
    end repeat
  end repeat
end tell`);
      if (ok && ok.includes('ok')) return true;
    }
    if (dev && names.some((n) => /^iTerm/.test(n))) {
      const ok = await osa(`tell application "iTerm2"
  repeat with w in windows
    repeat with t in tabs of w
      repeat with s in sessions of t
        if tty of s is "${dev}" then
          select w
          select t
          select s
          activate
          return "ok"
        end if
      end repeat
    end repeat
  end repeat
end tell`);
      if (ok && ok.includes('ok')) return true;
    }
    // Any other terminal or editor: bring the nearest ancestor that is a GUI app forward.
    for (const p of chain) {
      const ok = await osa(
        `tell application "System Events" to set frontmost of (first application process whose unix id is ${p.pid}) to true`,
      );
      if (ok !== null) return true;
    }
    return false;
  }

  async isFront() {
    return false;
  }

  dispose() {}
}
