// Adds (or removes) the Agent Deck hooks in each agent's hook configuration.
//
// The rules are the same for every agent:
//   - only touch an agent whose config folder exists (it is installed and set up)
//   - keep everything else in the file, including the user's own hooks
//   - back up the original file once, next to it, as <file>.agentdeck-backup
//   - recognise our entries by the hook script path and replace them in place
//   - never overwrite a file that does not parse
//   - on uninstall, remove only our entries
import fs from 'node:fs';
import path from 'node:path';
import { AGENTS, agentSpec } from './agents.js';
import { writeFileAtomic } from './paths.js';

export const AGENT_IDS = Object.keys(AGENTS);
/** Claude Code's hooked events (kept for callers that predate other agents). */
export const HOOK_EVENTS = AGENTS.claude.events;

const MARKER = /agentdeck[^"']*hook\.js/i;

function isOurs(handler) {
  if (!handler || typeof handler !== 'object') return false;
  const parts = [handler.command, handler.bash, handler.powershell, ...(Array.isArray(handler.args) ? handler.args : [])];
  return parts.some((p) => typeof p === 'string' && MARKER.test(p));
}

/**
 * Remove our handlers from a hooks object.
 *   grouped: { Event: [{ matcher?, hooks: [handler] }] }   (Claude Code, Codex, Gemini CLI)
 *   flat:    { event: [handler] }                          (Copilot CLI)
 */
function stripOurs(hooks, layout) {
  let removed = 0;
  for (const event of Object.keys(hooks)) {
    if (!Array.isArray(hooks[event])) continue;
    if (layout === 'flat') {
      const kept = hooks[event].filter((h) => !isOurs(h));
      removed += hooks[event].length - kept.length;
      hooks[event] = kept;
    } else {
      hooks[event] = hooks[event]
        .map((group) => {
          if (!group || !Array.isArray(group.hooks)) return group;
          const kept = group.hooks.filter((h) => !isOurs(h));
          removed += group.hooks.length - kept.length;
          return kept.length ? { ...group, hooks: kept } : null;
        })
        .filter(Boolean);
    }
    if (!hooks[event].length) delete hooks[event];
  }
  return removed;
}

function hasOurs(hooks, event, layout) {
  const list = hooks?.[event];
  if (!Array.isArray(list)) return false;
  return layout === 'flat' ? list.some(isOurs) : list.some((group) => (group?.hooks || []).some(isOurs));
}

function load(file) {
  if (!fs.existsSync(file)) return { settings: {}, raw: null };
  const raw = fs.readFileSync(file, 'utf8');
  const text = raw.replace(/^﻿/, '');
  // An empty file is treated as empty settings; anything else must parse. It
  // throws on invalid JSON: the caller reports it, and we never overwrite.
  const settings = text.trim() ? JSON.parse(text) : {};
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error(`${path.basename(file)} is not a JSON object`);
  return { settings, raw };
}

const backupOf = (file) => `${file}.agentdeck-backup`;

function save(file, settings, raw, { backup = true } = {}) {
  const text = `${JSON.stringify(settings, null, 2)}\n`;
  if (raw !== null && text.trim() === raw.trim()) return false;
  // The user's original file, saved once: later installs must not overwrite it with ours.
  if (raw !== null && backup && !fs.existsSync(backupOf(file))) fs.writeFileSync(backupOf(file), raw);
  writeFileAtomic(file, text);
  return true;
}

/** Where `agent` keeps the hooks we manage, and whether the agent is set up here at all. */
export function hookTarget(agent) {
  const spec = agentSpec(agent);
  return { dir: spec.configDir(), file: spec.hookFile(), present: fs.existsSync(spec.configDir()) };
}

/**
 * @param agent  key of AGENTS
 * @returns {{status: 'installed'|'unchanged'|'skipped'|'error', detail?: string}}
 */
export function installHooks(agent, { nodePath, hookScript }) {
  const spec = agentSpec(agent);
  const { file, present } = hookTarget(agent);
  if (!present) return { status: 'skipped', detail: `${spec.name} is not set up for this user (no ${spec.configDir()})` };
  try {
    const { settings, raw } = load(file);
    const before = JSON.stringify(settings.hooks ?? null);
    const hooks = settings.hooks && typeof settings.hooks === 'object' && !Array.isArray(settings.hooks) ? settings.hooks : {};
    replaceOurs(hooks, spec, { nodePath, hookScript });
    Object.assign(settings, spec.fileDefaults?.(settings) || {});
    settings.hooks = hooks;
    if (raw !== null && JSON.stringify(hooks) === before) return { status: 'unchanged', detail: file };
    save(file, settings, raw, { backup: !spec.ownFile });
    return { status: 'installed', detail: file };
  } catch (err) {
    return { status: 'error', detail: `${file}: ${err.message}` };
  }
}

/**
 * Put our current handler where our old one was, so that re-installing never
 * moves anything (Codex, for one, keys its hook trust by position in the file).
 * Our handlers for events we no longer hook are dropped; missing ones are appended.
 */
function replaceOurs(hooks, spec, options) {
  const wanted = new Set(spec.events);
  const placed = new Set();
  const swap = (event) => (h) => {
    if (!isOurs(h)) return [h];
    if (!wanted.has(event) || placed.has(event)) return [];
    placed.add(event);
    return [spec.handler(event, options)];
  };
  for (const event of Object.keys(hooks)) {
    if (!Array.isArray(hooks[event])) continue;
    if (spec.layout === 'flat') {
      hooks[event] = hooks[event].flatMap(swap(event));
    } else {
      hooks[event] = hooks[event]
        .map((group) => {
          if (!group || !Array.isArray(group.hooks) || !group.hooks.some(isOurs)) return group;
          const kept = group.hooks.flatMap(swap(event));
          return kept.length ? { ...group, hooks: kept } : null;
        })
        .filter(Boolean);
    }
    if (!hooks[event].length) delete hooks[event];
  }
  for (const event of spec.events) {
    if (placed.has(event)) continue;
    if (!Array.isArray(hooks[event])) hooks[event] = [];
    const handler = spec.handler(event, options);
    hooks[event].push(spec.layout === 'flat' ? handler : { ...spec.group?.(event), hooks: [handler] });
  }
}

export function removeHooks(agent) {
  const spec = agentSpec(agent);
  const { file } = hookTarget(agent);
  try {
    const { settings, raw } = load(file);
    if (raw === null || !settings.hooks || typeof settings.hooks !== 'object') return { status: 'unchanged' };
    const removed = stripOurs(settings.hooks, spec.layout);
    if (!removed) return { status: 'unchanged' };
    if (!Object.keys(settings.hooks).length) delete settings.hooks;
    const defaults = Object.keys(spec.fileDefaults?.({}) || {});
    const empty = !Object.keys(settings).some((k) => !defaults.includes(k));
    // A file we created (there is no backup of an original), with nothing of the user's left in it.
    if (empty && (spec.ownFile || !fs.existsSync(backupOf(file)))) {
      fs.rmSync(file, { force: true });
      return { status: 'removed', detail: `${removed} hook(s), and ${file}` };
    }
    save(file, settings, raw, { backup: !spec.ownFile });
    return { status: 'removed', detail: `${removed} hook(s) from ${file}` };
  } catch (err) {
    return { status: 'error', detail: `${file}: ${err.message}` };
  }
}

export function hooksInstalled(agent) {
  const spec = agentSpec(agent);
  try {
    const { settings } = load(hookTarget(agent).file);
    return spec.events.every((event) => hasOurs(settings.hooks, event, spec.layout));
  } catch {
    return false;
  }
}

/** Install for every agent that is set up on this machine. @returns {{[agent]: result}} */
export function installAllHooks(options, agents = AGENT_IDS) {
  return Object.fromEntries(agents.map((agent) => [agent, installHooks(agent, options)]));
}

export function removeAllHooks(agents = AGENT_IDS) {
  return Object.fromEntries(agents.map((agent) => [agent, removeHooks(agent)]));
}

/** {[agent]: true|false} for agents that are set up here; agents that are not are left out. */
export function hookStatus(agents = AGENT_IDS) {
  return Object.fromEntries(agents.filter((a) => hookTarget(a).present).map((a) => [a, hooksInstalled(a)]));
}

// Claude Code only (the original API).
export const installClaudeHooks = (options) => installHooks('claude', options);
export const removeClaudeHooks = () => removeHooks('claude');
export const claudeHooksInstalled = () => hooksInstalled('claude');
