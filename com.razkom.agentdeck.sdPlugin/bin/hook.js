#!/usr/bin/env node
// Agent-side client for Agent Deck. Reports what an agent session is doing to
// the Stream Deck plugin. It must never get in an agent's way: it prints
// nothing, and exits 0 whether or not the plugin is running.
//
//   hook.js claude                       Claude Code hook (event JSON on stdin)
//   hook.js <agent> [event]              hook for another supported agent (codex, copilot, gemini)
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

/** The event JSON. Resolves as soon as a complete JSON document has arrived, even if stdin stays open. */
function readStdin() {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve('');
    let text = '';
    const done = () => resolve(text);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      text += chunk;
      if (/[}\]]\s*$/.test(text)) {
        try {
          JSON.parse(text);
          done();
        } catch {}
      }
    });
    process.stdin.on('end', done);
    process.stdin.on('error', done);
    setTimeout(done, 2000).unref();
  });
}

async function readHook() {
  try {
    return JSON.parse(await readStdin());
  } catch {
    return null;
  }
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
  // Loaded here rather than imported at the top, so that even a broken install
  // ends in the catch-all below (exit 0) instead of an error the agent would see.
  const { AGENTS, mapHookEvent, foreignCaller } = await import('../lib/agents.js');

  if (mode === 'claude') {
    const hook = await readHook();
    if (!hook || typeof hook !== 'object') return 0;
    // Some other agents also run the hooks in Claude Code's settings files. Their
    // sessions are not Claude Code sessions; they report through their own mode.
    if (foreignCaller(hook, process.env)) return 0;
    await call('POST', '/hook/claude', { hook, proc });
    return 0;
  }

  if (Object.hasOwn(AGENTS, mode || '')) {
    const hook = await readHook();
    if (!hook || typeof hook !== 'object') return 0;
    const event = mapHookEvent(mode, args[0], hook);
    if (!event) return 0;
    await call('POST', '/hook/agent', { ...event, agent: mode, proc });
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

  // An agent hook must never fail, even one written for an agent this version does not know.
  if (mode && !['notify', 'run', 'status'].includes(mode) && /^[a-z][\w-]*$/.test(mode) && !process.stdin.isTTY) return 0;
  process.stderr.write(`usage: hook.js claude | ${Object.keys(AGENTS).filter((a) => a !== 'claude').join(' | ')} [event] | notify <state> [options] | run [options] -- <command> | status\n`);
  return 2;
}

main().then(
  (code) => process.exit(code),
  () => process.exit(0),
);
