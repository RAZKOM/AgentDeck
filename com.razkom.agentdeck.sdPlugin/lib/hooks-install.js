// Adds (or removes) the Agent Deck hooks in Claude Code's user settings.
// Idempotent: our entries are recognised by the hook script path and replaced in place.
import fs from 'node:fs';
import path from 'node:path';
import { claudeDir, writeFileAtomic } from './paths.js';

export const HOOK_EVENTS = [
  'SessionStart',
  'SessionEnd',
  'UserPromptSubmit',
  'PostToolUse',
  'PostToolUseFailure',
  'Notification',
  'Stop',
  'StopFailure',
];

const MARKER = /agentdeck[^"']*hook\.js/i;

const settingsPath = () => path.join(claudeDir(), 'settings.json');

function isOurs(handler) {
  if (!handler || handler.type !== 'command') return false;
  const haystack = [handler.command, ...(Array.isArray(handler.args) ? handler.args : [])].join(' ');
  return MARKER.test(haystack);
}

function stripOurs(hooks) {
  let removed = 0;
  for (const event of Object.keys(hooks)) {
    if (!Array.isArray(hooks[event])) continue;
    hooks[event] = hooks[event]
      .map((group) => {
        if (!group || !Array.isArray(group.hooks)) return group;
        const kept = group.hooks.filter((h) => !isOurs(h));
        removed += group.hooks.length - kept.length;
        return kept.length ? { ...group, hooks: kept } : null;
      })
      .filter(Boolean);
    if (!hooks[event].length) delete hooks[event];
  }
  return removed;
}

function ourHandler(nodePath, hookScript, event) {
  // Exec form (command + args): no shell, so paths with spaces need no quoting.
  const handler = { type: 'command', command: nodePath, args: [hookScript, 'claude'], timeout: 10 };
  // Run in the background so agents never wait on us. The exception is SessionEnd:
  // Claude is exiting, and a backgrounded hook may not get the chance to report.
  if (event !== 'SessionEnd') handler.async = true;
  return handler;
}

function load() {
  const file = settingsPath();
  if (!fs.existsSync(file)) return { file, settings: {}, raw: null };
  const raw = fs.readFileSync(file, 'utf8');
  const settings = JSON.parse(raw.replace(/^﻿/, '')); // throws on invalid JSON: caller reports, we never overwrite
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('settings.json is not an object');
  return { file, settings, raw };
}

function save(file, settings, raw) {
  const text = `${JSON.stringify(settings, null, 2)}\n`;
  if (raw !== null && text.trim() === raw.trim()) return false;
  if (raw !== null) {
    const backup = `${file}.agentdeck-backup`;
    if (!fs.existsSync(backup)) fs.writeFileSync(backup, raw);
  }
  writeFileAtomic(file, text);
  return true;
}

/** @returns {{status: 'installed'|'unchanged'|'skipped'|'error', detail?: string}} */
export function installClaudeHooks({ nodePath, hookScript }) {
  if (!fs.existsSync(claudeDir())) return { status: 'skipped', detail: 'Claude Code is not set up for this user (no ~/.claude)' };
  try {
    const { file, settings, raw } = load();
    const before = JSON.stringify(settings.hooks || {});
    const hooks = settings.hooks && typeof settings.hooks === 'object' ? settings.hooks : {};
    stripOurs(hooks);
    for (const event of HOOK_EVENTS) {
      if (!Array.isArray(hooks[event])) hooks[event] = [];
      hooks[event].push({ hooks: [ourHandler(nodePath, hookScript, event)] });
    }
    settings.hooks = hooks;
    if (JSON.stringify(hooks) === before) return { status: 'unchanged' };
    save(file, settings, raw);
    return { status: 'installed', detail: file };
  } catch (err) {
    return { status: 'error', detail: err.message };
  }
}

export function removeClaudeHooks() {
  try {
    const { file, settings, raw } = load();
    if (raw === null || !settings.hooks) return { status: 'unchanged' };
    const removed = stripOurs(settings.hooks);
    if (!removed) return { status: 'unchanged' };
    if (!Object.keys(settings.hooks).length) delete settings.hooks;
    save(file, settings, raw);
    return { status: 'removed', detail: `${removed} hook(s) from ${file}` };
  } catch (err) {
    return { status: 'error', detail: err.message };
  }
}

export function claudeHooksInstalled() {
  try {
    const { settings } = load();
    return HOOK_EVENTS.every((event) =>
      (settings.hooks?.[event] || []).some((group) => (group.hooks || []).some(isOurs)),
    );
  } catch {
    return false;
  }
}
