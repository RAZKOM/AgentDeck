// Manual check of window + tab focusing on Windows. Opens two throwaway Windows
// Terminal windows, focuses consoles inside them, and closes them again.
//   node tools/manual-focus.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { WindowsFocus } from '../com.razkom.agentdeck.sdPlugin/lib/focus/win.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-focus-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Each tab runs a tiny script from a file: Windows Terminal treats ";" on its command
// line as a separator, so inline PowerShell commands cannot be passed safely.
const script = path.join(dir, 'tab.ps1');
const stopFile = path.join(dir, 'stop');
fs.writeFileSync(script, `param($Out, $Title, $Stop)
$Host.UI.RawUI.WindowTitle = $Title
Set-Content -LiteralPath $Out $PID
for ($i = 0; $i -lt 300 -and -not (Test-Path -LiteralPath $Stop); $i++) { Start-Sleep -Milliseconds 300 }
exit 0
`);
const tab = (name, title) => ['powershell', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, path.join(dir, name), title, stopFile];
const wt = (...tabs) => spawn('wt.exe', ['-w', 'new', ...tabs.flatMap((t, i) => (i ? [';', 'nt', ...t] : ['nt', ...t]))], { detached: true, stdio: 'ignore' }).unref();
const pidOf = (name) => Number(fs.readFileSync(path.join(dir, name), 'utf8').trim());

wt(tab('one', 'adtest-one'), tab('two', 'adtest-two'), tab('same1', 'adtest-same'), tab('same2', 'adtest-same'));
await sleep(4000);
wt(tab('cover', 'adtest-cover')); // takes the foreground, so the first window is now in the background
await sleep(3000);

const closeTabs = () => fs.writeFileSync(stopFile, ''); // the tab scripts exit cleanly, which closes their tabs
let pids;
try {
  pids = Object.fromEntries(['one', 'two', 'same1', 'same2', 'cover'].map((n) => [n, pidOf(n)]));
} catch (err) {
  closeTabs();
  console.log('could not start the test terminals:', err.message);
  process.exit(1);
}
const focus = new WindowsFocus();
await focus.start();
const results = [];
const check = (name, ok, detail) => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${detail}`);
};
try {
  const front = async (n) => (await focus.request('front', pids[n], '')).front;
  check('cover window starts in front', await front('cover'), '');
  let r = await focus.request('focus', pids.one, '');
  await sleep(300);
  check('raise background window + select tab by title', r.ok && r.tab === 'title' && (await front('one')) && !(await front('two')), JSON.stringify(r));
  r = await focus.request('focus', pids.two, '');
  await sleep(300);
  check('switch to another tab in the same window', r.ok && r.tab === 'title' && (await front('two')) && !(await front('one')), JSON.stringify(r));
  r = await focus.request('focus', pids.same1, '');
  await sleep(300);
  check('two tabs with the same title: found via marker', r.ok && r.tab === 'marker' && (await front('same1')), JSON.stringify(r));
  r = await focus.request('focus', pids.cover, '');
  await sleep(300);
  check('single-tab window', r.ok && r.tab === 'single' && (await front('cover')) && !(await front('same1')), JSON.stringify(r));
  const chain = await focus.chain(pids.one);
  check('process ancestry', chain[0].pid === pids.one && chain.some((p) => /WindowsTerminal/i.test(p.name)), chain.map((p) => p.name).join(' < '));
} finally {
  focus.dispose();
  closeTabs();
}
console.log(results.every(Boolean) ? 'all focus checks passed' : 'some focus checks FAILED');
process.exit(results.every(Boolean) ? 0 : 1);
