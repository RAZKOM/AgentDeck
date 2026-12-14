#!/usr/bin/env node
// Agent-side client for Agent Deck. Reports what an agent session is doing to
// the Stream Deck plugin. It must never get in an agent's way: it prints
// nothing, and exits 0 whether or not the plugin is running.
//
//   hook.js claude                       Claude Code hook (event JSON on stdin)
//   hook.js notify <state> [options]     any other agent; state: start|busy|attention|done|idle|error|end
//   hook.js run [options] -- <command>   run a command as a tracked session
//   hook.js status                       print the sessions the plugin knows about
// options: --agent <name>  --title <text>  --id <session id>  --cwd <dir>  --pid <pid>  --detail <text>
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';

const DATA_DIR = process.env.AGENTDECK_HOME || path.join(os.homedir(), '.agentdeck');

function runtime() {
  try {
    return JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'runtime.json'), 'utf8'));
  } catch {
    return null;
  }
}

function call(method, route, body, timeout = 2500) {
  return new Promise((resolve) => {
    const rt = runtime();
    if (!rt || !rt.port) return resolve(null);
    const data = body === undefined ? '' : JSON.stringify(body);
    const req = http.request(
      {
        host: '127.0.0.1',
        port: rt.port,
        path: route,
        method,
        timeout,
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), 'x-agentdeck-token': rt.token },
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (text += chunk));
        res.on('end', () => {
          try {
            resolve(JSON.parse(text));
          } catch {
            resolve(null);
          }
        });
      },
    );
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
    req.end(data);
  });
}

function readStdin() {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve('');
    let text = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => (text += chunk));
    process.stdin.on('end', () => resolve(text));
    process.stdin.on('error', () => resolve(text));
    setTimeout(() => resolve(text), 2000).unref();
  });
}

function parseOptions(args) {
  const opts = {};
  const rest = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--') {
      rest.push(...args.slice(i + 1));
      break;
    }
    const m = /^--(agent|title|id|cwd|pid|detail)$/.exec(args[i]);
    if (m && i + 1 < args.length) opts[m[1]] = args[++i];
    else rest.push(args[i]);
  }
  return { opts, rest };
}

const proc = { pid: process.pid, ppid: process.ppid };

async function main() {
  const [mode, ...args] = process.argv.slice(2);

  if (mode === 'claude') {
    const text = await readStdin();
    let hook;
    try {
      hook = JSON.parse(text);
    } catch {
      return 0;
    }
    await call('POST', '/hook/claude', { hook, proc });
    return 0;
  }

  if (mode === 'notify') {
    const { opts, rest } = parseOptions(args);
    await call('POST', '/event', {
      agent: opts.agent || 'agent',
      state: rest[0],
      id: opts.id,
      title: opts.title,
      detail: opts.detail,
      cwd: opts.cwd,
      defaultCwd: process.cwd(),
      pid: opts.pid ? Number(opts.pid) : undefined,
      proc,
    });
    return 0;
  }

  if (mode === 'run') {
    const { opts, rest } = parseOptions(args);
    if (!rest.length) {
      process.stderr.write('usage: hook.js run [--agent name] [--title text] -- <command> [args...]\n');
      return 2;
    }
    const agent = opts.agent || path.basename(rest[0]).replace(/\.(exe|cmd|bat|ps1)$/i, '');
    const base = { agent, pid: process.pid, title: opts.title, cwd: process.cwd() };
    await call('POST', '/event', { ...base, state: 'start' });
    const child = spawn(rest[0], rest.slice(1), { stdio: 'inherit', shell: process.platform === 'win32' });
    // The wrapped program owns the terminal; let it decide what Ctrl+C means.
    process.on('SIGINT', () => {});
    const code = await new Promise((resolve) => {
      child.on('error', (err) => {
        process.stderr.write(`${err.message}\n`);
        resolve(127);
      });
      child.on('exit', (status, signal) => resolve(status ?? (signal ? 1 : 0)));
    });
    await call('POST', '/event', { ...base, state: 'end' });
    return code;
  }

  if (mode === 'status') {
    const reply = await call('GET', '/sessions');
    process.stdout.write(reply ? `${JSON.stringify(reply, null, 2)}\n` : 'Agent Deck plugin is not running.\n');
    return reply ? 0 : 1;
  }

  process.stderr.write('usage: hook.js claude | notify <state> [options] | run [options] -- <command> | status\n');
  return 2;
}

main().then(
  (code) => process.exit(code),
  () => process.exit(0),
);
