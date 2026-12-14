<p align="center">
  <img src="docs/logo.svg" width="96" alt="Agent Deck logo">
</p>

# Agent Deck

*A Stream Deck key for every coding agent you have running.*

Start a Claude Code session and it appears on a free key of your Stream Deck.
The key shows what the session is doing, flashes when it needs you, and brings
its terminal to the front when you press it. When the session ends, the key
goes dark again.

<p align="center">
  <img src="docs/demo.svg" width="800" alt="A Stream Deck where free keys show running agent sessions: one working, one flashing amber for a permission prompt, one turning green when it finishes">
</p>

- **Keys spawn and despawn on their own.** Sessions fill free keys as they
  start and hand them back when they exit. A session keeps its key for as long
  as it lives, so nothing shuffles around.
- **Flashes when an agent needs you.** A permission prompt or a question
  flashes amber, a finished turn flashes green, an error flashes red.
- **Press to jump there.** The key raises that session's terminal window and
  selects the right tab in Windows Terminal.
- **Stops flashing the way you would expect.** Press the key, answer the
  prompt, send the next message, or just switch to that terminal.
- **Sets itself up.** One command installs the plugin, finds the free keys on
  your deck (or adds a page when there are none) and connects Claude Code.
- **Nothing to install first.** No Node.js, no npm, no build step. It runs on
  the runtime that ships inside the Stream Deck app and has no dependencies.

## Install

You need the [Stream Deck app](https://www.elgato.com/downloads) 6.5 or newer,
opened at least once with your deck connected.

| Platform | Steps |
|---|---|
| Windows | [Download the repository](https://github.com/RAZKOM/AgentDeck/archive/refs/heads/main.zip) and unzip it, or `git clone https://github.com/RAZKOM/AgentDeck`. Then double-click `setup.cmd` |
| macOS | `git clone https://github.com/RAZKOM/AgentDeck && cd AgentDeck && ./setup.sh` (see [Platform support](#platform-support) first) |

Setup does four things:

1. Copies the plugin into Stream Deck's plugin folder.
2. Looks at the profile each deck is showing and turns free keys on its
   current page into **Agent Slot** keys, up to 8. If that page has no free
   keys, it adds a new page called "Agents" instead.
3. Adds hooks to `~/.claude/settings.json` so Claude Code reports session
   activity. Your existing settings and hooks are kept, and the original file
   is saved next to it as `settings.json.agentdeck-backup`.
4. Restarts the Stream Deck app. This part is required: Stream Deck only reads
   key layouts when it starts.

Your profiles are copied to `~/.agentdeck/backups/` before anything is
changed. Setup is safe to run again at any time. It only adds what is missing.

To see what it would do without changing anything:

```
.\setup.cmd --dry-run
```

After that there is nothing to launch. The plugin starts and stops with the
Stream Deck app.

### Options

| Option | Effect |
|---|---|
| `--dry-run` | Print the plan and exit |
| `--max <n\|all>` | Agent Slot keys per profile (default 8). `all` uses every free key |
| `--profile <name>` | Set up that profile instead of the one being shown |
| `--all-profiles` | Set up every profile |
| `--new-page` | Put the slots on a new dedicated page even when there are free keys |
| `--grid <CxR>` | Key grid for hardware setup does not recognise, for example `5x3` |
| `--no-layout` | Install the plugin and hooks only |
| `--no-hooks` | Leave Claude Code's settings alone |
| `--no-restart` | Never quit Stream Deck (keys cannot be placed while it runs) |

You can also place keys by hand: drag **Agent Deck > Agent Slot** onto any key
in the Stream Deck app. Slots need no configuration.

### Uninstall

`.\setup.cmd uninstall` (or `./setup.sh uninstall`) removes the hooks, every
Agent Slot key, any "Agents" page that setup created, the plugin, and
`~/.agentdeck`.

## What the keys show

<p align="center">
  <img src="docs/states.svg" width="840" alt="The looks a key can have: idle, working, needs permission, asked a question, finished, error, more sessions than keys, empty slot">
</p>

| Key | Meaning |
|---|---|
| Dark, `IDLE` | Waiting for your next message. Nothing new to see |
| Blue, `WORKING` | The agent is busy |
| Blue, `BACKGROUND` | The turn ended, but subagents or background commands it started are still running. It turns to `DONE` when they have finished |
| Flashing amber, `PERMISSION` or `QUESTION` | Blocked until you answer |
| Flashing green, `DONE` | Finished a turn you have not looked at yet |
| Flashing red, `ERROR` | The turn ended with an error |
| `+N more agents` | More sessions than slots. Press to page through them. It flashes when a hidden session needs you, and pressing it jumps to that session |
| Faint dashed outline | An empty slot |

Each key shows the project folder and, under it, the session's name.

Open any Agent Slot in the Stream Deck app to change how it behaves: whether a
finished turn flashes, whether a turn that left subagents or background
commands running counts as finished, the flash speed, whether looking at the
terminal counts as "seen", whether working keys animate, and how empty slots
look.

## Other agents

Claude Code works out of the box. Anything else can report through the bundled
`hook.js`, which lives in the installed plugin folder
(`%APPDATA%\Elgato\StreamDeck\Plugins\com.razkom.agentdeck.sdPlugin\bin\hook.js`
on Windows):

```sh
node hook.js run --agent aider -- aider          # give any command a key for as long as it runs
node hook.js notify attention --agent codex      # report a state from the agent's own hooks
node hook.js notify busy --agent codex --title "refactor db layer"
node hook.js status                              # what the plugin currently knows
```

States are `start`, `busy`, `attention`, `done`, `idle`, `error` and `end`.

`notify` works out which session it belongs to from the process that called
it, so the key knows which window to raise. Pass `--id <something stable>` or
`--pid <pid>` when calling it from outside the agent's own process tree. If
the plugin is not running, `hook.js` does nothing and exits successfully, so it
is safe to leave wired up.

Only Claude Code has been tested end to end. The commands above are the
building blocks for wiring up other tools.

## How it works

```
Claude Code --hooks--> hook.js --HTTP on localhost--> plugin --> Stream Deck keys
     |                                                  ^
     +------ session list (pid, name, status) ----------+
```

1. **The plugin.** A small Node.js program with no dependencies. It talks to
   the Stream Deck app over its plugin WebSocket and listens on `127.0.0.1`
   for events. Every request needs a random token kept in
   `~/.agentdeck/runtime.json`, so other programs and web pages cannot inject
   events.
2. **Session state.** It comes from two places: Claude Code hooks
   (`SessionStart`, `UserPromptSubmit`, `Notification`, `Stop`, `SessionEnd`
   and a few more) and the session list Claude Code keeps for `claude agents`.
   The second is how sessions that were already running show up, and how the
   plugin learns that you answered a prompt in the terminal.
3. **Hooks.** The plugin keeps its Claude Code hooks installed and pointing at
   the right place every time it starts. You can turn that off in the key's
   settings.
4. **Finding the window.** On Windows the plugin asks which window hosts the
   session's console, so it works with several terminal windows and tabs. The
   tab is selected through UI Automation.
5. **Placing keys.** Stream Deck plugins cannot add keys to a deck while it
   runs. That is why setup writes Agent Slot keys into the profile files while
   the app is closed. Afterwards they are ordinary keys: move, copy or delete
   them in the Stream Deck app.

For memory, CPU and speed figures, see the [FAQ](#faq).

Logs go to `~/.agentdeck/plugin.log`. Set the environment variable
`AGENTDECK_DEBUG=1` for the Stream Deck app to log every event.

## Platform support

| Platform | Status |
|---|---|
| Windows 10/11, Stream Deck 7 | Developed and tested here. Window and tab focusing is tested with Windows Terminal. Other terminals (VS Code, the classic console, WezTerm and so on) fall back to raising the window that owns the session |
| macOS | Implemented but **not yet tested on a Mac**. Setup, hooks and key rendering share the Windows code. Window focusing uses AppleScript (Terminal and iTerm2 tabs by tty, other apps by process) and may ask for Automation or Accessibility permission. Reports welcome |

Key grids are known for Stream Deck, MK.2, Mini, XL, +, Neo, Studio and the
Modules. On anything else setup declines to guess and asks for `--grid`.

## Limitations

- When a deck's current page is full, the new "Agents" page becomes the page
  being shown, with a key to go back. Decks without page buttons need a "Next
  Page" key on the first page to return to it.
- In Windows Terminal, a session running in a split pane selects its tab, not
  the individual pane.
- In VS Code's integrated terminal the right VS Code window is raised, but the
  terminal panel inside it is not switched.
- Sessions in SSH, WSL or containers are only seen if their hooks can reach the
  plugin on this machine.

## FAQ

**Does it use up my Claude usage or add tokens to my sessions?**
No. Agent Deck never calls a model or any API. Its hooks print nothing, so
nothing is added to the conversation, and they do not change what Claude Code
does. Everything else it reads, such as Claude Code's session list, is a local
file.

**Does it slow Claude Code down?**
No. The hooks run in the background (`async`), so Claude Code does not wait
for them. The one exception is `SessionEnd`, which runs while Claude Code is
exiting so the key is cleared reliably. Each hook call takes about 70 ms from
start to finish on Windows, most of which is starting Node.js.

**How quickly do the keys update?**
Within a fraction of a second. A hook reaches the plugin in well under 100 ms
and the key is redrawn about 15 ms later. Changes that only show up in Claude
Code's session list (for example, you answered a prompt in the terminal) are
picked up as soon as the file changes, with a check every 2 seconds as a
fallback.

**How much memory, CPU and GPU does it use?**
Measured on Windows 11 with sessions running:

| Process | Memory (working set) |
|---|---|
| Plugin (Node.js that ships with Stream Deck) | about 40 MB |
| Window-focusing helper (Windows PowerShell) | about 125 MB |

Together they used about 3.5 seconds of CPU time in their first 15 minutes,
well under 1% of one core.

The PowerShell helper stays running so that pressing a key raises the window
right away instead of starting PowerShell each time. On macOS there is no
helper; focusing runs a short AppleScript when you press a key.

It does not use the GPU. Keys are small SVG images that the Stream Deck app
draws. While a key is flashing or animating, the plugin redraws it a few times
a second (twice by default), and only sends images that actually changed. When
nothing is flashing it does no drawing at all.

**Does it send anything over the internet?**
No. The only network traffic is between the hooks and the plugin on
`127.0.0.1`, protected by a random token. There is no telemetry and no update
check.

**Can it see my prompts or code?**
Claude Code hands every hook a small JSON description of the event, and for
`UserPromptSubmit` that includes the prompt text. The hook passes it to the
plugin on this machine, which only looks at the event type, session id,
project folder and session name. Nothing from it is stored, and the log only
records event names.

**What happens if the Stream Deck app is closed?**
Nothing breaks. The hooks notice that the plugin is not running, exit
successfully within about 50 ms and do nothing. Sessions that are still running
show up again when the Stream Deck app starts.

**What if I run more sessions than I have keys?**
The last slot becomes a `+N more agents` key. Press it to page through the
rest. It flashes when a hidden session needs you.

**Does it work with more than one Stream Deck?**
Yes. Every deck with Agent Slot keys shows your sessions on its own keys.

**Does it need administrator rights?**
No. Everything goes in your user profile: the Stream Deck plugin folder,
`~/.claude/settings.json` and `~/.agentdeck`.

**I removed the hooks by hand and they came back.**
The plugin puts its hooks back whenever it starts. Untick "Keep the Claude Code
hooks installed" in any Agent Slot's settings, or run `setup uninstall` to remove everything.

**Will it mess up my Stream Deck profiles or Claude Code settings?**
Setup backs up both before changing anything (see [Install](#install)), only
adds what is missing, and `--dry-run` shows the plan first. Uninstall removes
only what Agent Deck added.

## Development

```
npm test                             # unit and end-to-end tests against a mock Stream Deck, no hardware needed
node tools/live-preview.mjs          # run the plugin against your real sessions and print what each key would show
node tools/manual-focus.mjs          # Windows: opens two throwaway terminals and checks window and tab focusing
.\setup.cmd --dev                    # link the plugin folder instead of copying it, for live editing
node scripts/make-readme-images.mjs  # rebuild docs/demo.svg and docs/states.svg from the real key renderer
node scripts/make-icons.mjs          # rebuild the PNG plugin icon
```

```
com.razkom.agentdeck.sdPlugin/   the plugin (this folder is what Stream Deck loads)
  bin/plugin.js                  entry point
  bin/hook.js                    agent-side reporter
  lib/                           sessions, key rendering, slot assignment, focus, profile editing
scripts/                         setup, uninstall, image generators
test/                            mock Stream Deck and automated tests
tools/                           manual checks that need a real desktop
docs/                            images used in this README
```

## License

[MIT](LICENSE)

Agent Deck is an independent project. It is not affiliated with Elgato or
Anthropic.
