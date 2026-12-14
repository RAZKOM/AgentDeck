// Windows: window lookup and focusing through a persistent Windows PowerShell helper.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { log, debug } from '../log.js';

const HELPER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'win-helper.ps1');
const TIMEOUT_MS = 4000;

export class WindowsFocus {
  constructor() {
    this.child = null;
    this.ready = null;
    this.pending = new Map();
    this.nextId = 1;
    this.buffer = '';
    this.failures = 0;
  }

  start() {
    if (this.ready) return this.ready;
    this.ready = new Promise((resolve) => {
      const root = process.env.SystemRoot || 'C:\\Windows';
      const exe = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      // Run the script as a script block rather than with -File so a Restricted
      // execution policy (the Windows default) does not stop it.
      const command = `& ([ScriptBlock]::Create((Get-Content -Raw -LiteralPath '${HELPER.replace(/'/g, "''")}')))`;
      const child = spawn(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command], {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      this.child = child;
      let settled = false;
      const settle = (ok) => {
        if (settled) return;
        settled = true;
        resolve(ok);
      };
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        this.buffer += chunk;
        let nl;
        while ((nl = this.buffer.indexOf('\n')) >= 0) {
          const line = this.buffer.slice(0, nl).replace(/\r$/, '');
          this.buffer = this.buffer.slice(nl + 1);
          if (line === 'ready') {
            this.failures = 0;
            settle(true);
            continue;
          }
          const tab = line.indexOf('\t');
          if (tab < 0) continue;
          const waiter = this.pending.get(line.slice(0, tab));
          if (!waiter) continue;
          this.pending.delete(line.slice(0, tab));
          clearTimeout(waiter.timer);
          try {
            waiter.resolve(JSON.parse(line.slice(tab + 1)));
          } catch {
            waiter.resolve({ error: 'bad reply' });
          }
        }
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk) => log('focus helper:', chunk.trim().slice(0, 400)));
      const gone = (why) => {
        if (this.child !== child) return;
        log('focus helper stopped:', why);
        this.child = null;
        this.ready = null;
        this.failures++;
        for (const waiter of this.pending.values()) {
          clearTimeout(waiter.timer);
          waiter.resolve({ error: 'helper stopped' });
        }
        this.pending.clear();
        settle(false);
      };
      child.on('error', (err) => gone(err.message));
      child.on('exit', (code) => gone(`exit ${code}`));
      setTimeout(() => settle(false), 15000);
    });
    return this.ready;
  }

  async request(command, ...args) {
    if (this.failures > 5) return { error: 'helper unavailable' };
    if (!(await this.start()) || !this.child) return { error: 'helper unavailable' };
    const id = String(this.nextId++);
    const clean = args.map((a) => String(a ?? '').replace(/[\t\r\n]/g, ' '));
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({ error: 'timeout' });
      }, TIMEOUT_MS);
      this.pending.set(id, { resolve, timer });
      this.child.stdin.write(`${[id, command, ...clean].join('\t')}\n`);
    });
  }

  /** [{pid, name}] starting at `pid` and walking up through its parents. */
  async chain(pid) {
    const reply = await this.request('chain', pid);
    return reply.chain || [];
  }

  async focus(session, hint) {
    if (!session.pid) return false;
    const reply = await this.request('focus', session.pid, hint);
    debug('focus', session.key, reply);
    return Boolean(reply.ok);
  }

  async isFront(session, hint) {
    if (!session.pid) return false;
    const reply = await this.request('front', session.pid, hint);
    return Boolean(reply.front);
  }

  dispose() {
    const child = this.child;
    this.child = null;
    if (child) {
      try {
        child.stdin.end();
        child.kill();
      } catch {}
    }
  }
}
