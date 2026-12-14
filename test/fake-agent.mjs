// Stands in for a coding agent's process in the end-to-end tests. It runs the
// hook commands it is sent, the way an agent does (directly, or through
// PowerShell, cmd or sh), so each hook's parent process is this one, and it
// exits when told to, so the tests can watch a session's process go away.
//
// Protocol: one JSON object per line on stdin, one reply per line on stdout.
//   {id, run: {kind: 'exec'|'powershell'|'cmd'|'sh', args?, command?, stdin?}}  -> {id, code, out}
//   {exit: true}                                                                -> exits
import { spawn } from 'node:child_process';
import readline from 'node:readline';

const [hookScript] = process.argv.slice(2);

function run({ kind = 'exec', args = [], command = '', stdin = '' }) {
  const [file, argv, extra] =
    kind === 'exec' ? [process.execPath, [hookScript, ...args], {}]
    : kind === 'powershell' ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {}]
    : kind === 'cmd' ? [process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${command}"`], { windowsVerbatimArguments: true }]
    : ['/bin/sh', ['-c', command], {}];
  return new Promise((resolve) => {
    const child = spawn(file, argv, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, ...extra });
    let out = '';
    child.stdout.on('data', (c) => (out += c));
    child.stderr.on('data', (c) => (out += c));
    child.on('error', (err) => resolve({ code: -1, out: err.message }));
    child.on('exit', (code) => resolve({ code, out }));
    child.stdin.on('error', () => {});
    child.stdin.end(stdin);
  });
}

readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  const msg = JSON.parse(line);
  if (msg.exit) process.exit(0);
  const result = await run(msg.run);
  process.stdout.write(`${JSON.stringify({ id: msg.id, ...result })}\n`);
});
process.stdin.on('end', () => process.exit(0));
