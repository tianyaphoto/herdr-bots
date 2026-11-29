# herdr-bots

English | [简体中文](README.zh-CN.md)

Always-on Claude Code bots for [Herdr](https://herdr.dev). Each bot gets its own Herdr space, home folder, memory and permissions. It wakes on events (schedules, messages from you, reports from its workers), decides what to do, delegates to worker agents, and asks you before anything outward-facing. A supervisor that spends no tokens keeps it alive 24/7, and a sidebar mod shows every bot, what it's doing, and what needs your decision.

The code is plain Node.js with no dependencies. The shared bot protocol (`templates/common/PROTOCOL.md`) and the example bot are written in Chinese; Claude follows them fine either way, and you can translate them for your own bots.

## How it fits together

```
Herdr sidebar "Bots" mod       Read-only status; every button calls the bot CLI. Close the window and bots keep running
        │
Supervisor (bot supervise)     Runs in an hc terminal and reconciles every 20 s (plain script, no tokens)
  ↑ launchd checks its heartbeat every 5 min and restarts it if it stopped
        │ hc run / hc send
One bot = one Herdr space
  brain    Interactive Claude Code (opus by default). Decides and delegates; costs nothing while idle
  workers  Claude Code sessions the brain starts with `bot worker` (sonnet by default). They write a handover and report back
```

- **Event-driven**: the inbox `inbox/` holds one file per event. When there is a new event and the brain is idle, the supervisor wakes it.
- **You decide**: anything the brain needs your call on goes into `approvals/`; you approve or reject it in the sidebar. Reports land in `outbox/`.
- **Survives restarts**: all state lives in files (`NOW.md`, `HANDOVER.md`, `STATE.md`, `memory/`). If the brain crashes, a new session picks up within 10 s; after 24 hours, the session is replaced the next time it is idle. Workers outlive the brain, and their reports still reach the inbox.
- **Never stuck on a prompt**: brain and workers run in Claude Code's `dontAsk` mode with an allowlist, so they never wait on a permission dialog; anything outside the allowlist is denied.

## Requirements

- macOS (the supervisor relies on launchd; nothing else is macOS-specific, but other systems are untested)
- [Herdr](https://herdr.dev) desktop with herdr-core (the `hc` command)
- [Claude Code](https://claude.com/claude-code), signed in. For unattended use, get a long-lived token with `claude setup-token` (normal sign-ins expire)
- Node.js 22+

## Install

```sh
git clone https://github.com/tianyaphoto/herdr-bots ~/code/herdr-bots
cd ~/code/herdr-bots
npm test                                 # unit tests, to check your setup
ln -s "$PWD/bin/bot" /usr/local/bin/bot  # optional: put it on PATH
bot install                              # launchd keepalive + sidebar mod (symlinked into ~/.config/herdr-app/mods/bots)
```

To add Bots to the sidebar, don't edit Herdr's built-in layout; clone it and add a block:

```sh
herdr-app do layout.clone --name main --as main-bots
```

Then edit `~/.config/herdr-app/layouts/main-bots.json` and add this to the `children` of the `"id": "sidebar-lists"` column (between spaces and agents works well):

```json
{ "id": "bots", "type": "block", "content": { "mod": "bots" }, "size": { "weight": 1 }, "min": 90 }
```

The window refreshes as soon as you save. To go back: `herdr-app do layout.switch --name main`.

## Your first bot

```sh
bot new digest            # uses the bundled example template: a daily digest
bot start digest
```

On first start Claude Code asks two things: whether to trust the folder, and whether CLAUDE.md may import external files (the `@PROTOCOL.md` line in the persona). Answer once in the bot's Herdr space and it's remembered. For bots in open mode, the supervisor answers both (see [Open mode](#open-mode-at-your-own-risk)). After starting, run `bot status <name>` and make sure it's actually working before you walk away.

Day to day:

```sh
bot list                                       # every bot and its status
bot status digest                              # one bot: model, what it's doing, workers, approvals
bot send digest "Follow AI coding tools and open models"   # leave a message
bot approve digest <id> [--note text]          # approve (or click in the sidebar)
bot restart digest                             # replace just the brain after editing its config
bot stop digest                                # disable (ends its workers too)
```

You can also type straight into the brain's terminal in the bot's space; that's a face-to-face chat.

## Writing your own bot

A template is a folder in `templates/<name>/` (shared with the repo) or `~/bots/.templates/<name>/` (private, stays out of the repo). Create a bot from it with `bot new <bot> --template <name>`:

| File | What goes in it |
|---|---|
| `CLAUDE.md` | Persona and duties: who it is, what to do on each scheduled event, when to file an approval, what it must never do. Keep `@PROTOCOL.md` near the top (the shared operating protocol) |
| `bot.json` | Title, avatar, models, worker cap, schedule, permissions, hooks (below) |
| anything else | Copied as-is into the bot's home (e.g. starting content for `memory/`). `{{NAME}}`, `{{CLI}}`, `{{REPO}}`, `{{BOT_DIR}}`, `{{HOME}}` in text files are replaced |

How the brain operates (on start, when woken, delegating to workers, asking you, working with other bots, hard rules) is in `templates/common/PROTOCOL.md`, shared by every bot. Each time a brain starts, the `PROTOCOL.md` in its home is refreshed from there, so protocol changes reach existing bots too.

`bot.json`:

```jsonc
{
  "title": "Daily digest", "avatar": "📰", "enabled": true,
  "brain":   { "model": "opus", "effort": "medium", "rotateHours": 24, "remote": false },
  // model: opus / sonnet / haiku or a full model id; effort: low / medium / high / xhigh / max (omit for Claude Code's default)
  // rotateHours: replace the session after this many hours, when idle; remote: see "Watch a bot from your phone"
  "workers": { "max": 2, "model": "sonnet", "effort": "low", "reapIdleMinutes": 120 },
  "skills":  ["my-skill"],          // symlinked into the bot's .claude/skills/ (user skills don't load with project-only settings)
  "schedule": [                     // "daily 09:00" | "weekly mon 09:30" | "every 6h"
    { "id": "daily-digest", "when": "daily 09:00", "task": "Text dropped into the inbox when it fires" }
  ],
  "permissions": {
    "brainWritable":  ["~/notes/digest"],   // where the brain may write besides its home (a path with an extension is a single file)
    "workerWritable": ["~/notes/digest"],   // where workers may write besides runs/ and memory/
    "workerWeb": true,                      // may workers use WebSearch / WebFetch (the brain never has web access)
    "workerBash": ["python3 ~/tools/fetch.py *"],  // extra commands workers may run (prefix match; arguments must be safe)
    "extraDeny":  ["Edit(~/notes/rules.md)"],      // extra deny rules, added as-is for both roles
    "talksTo":    ["other"],                // bots it may message (see "Messages between bots")
    "acceptsFrom": ["other"]                // bots it accepts messages from
  },
  "hooks": {},                      // Claude Code hooks, same format as settings.json, added for both roles
  "settings": {}                    // merged as-is into the Claude Code settings (e.g. enabledPlugins, disableAllHooks)
}
```

## Changing a running bot

Everything about a bot lives in `~/bots/<name>/`. Edit the files, then run `bot restart <name>`:

| To change | Edit |
|---|---|
| Models, effort, worker cap, schedule, permissions, phone access | `bot.json` |
| Persona, duties, which skill to use when, what it must not do | `CLAUDE.md` |
| Give it a skill | Add the name to `skills` in `bot.json` (the skill must be in `~/.claude/skills/<name>/`), and say in `CLAUDE.md` when to use it. Loaded but never mentioned, it will rarely think to use it |
| What it remembers | `memory/` |

`bot restart` replaces only the brain; workers keep going. It refuses while the brain is mid-task (use `--force` to override), and it doesn't count as a crash, so it never triggers the backoff. You can also skip it: the brain reads the new config the next time its session is replaced.

The brain can't edit its own `bot.json`, `CLAUDE.md` or `PROTOCOL.md` (permissions forbid it). Only you can.

### Watch a bot from your phone (Remote Control)

Set `"brain": { "remote": true }` in `bot.json` and the brain starts with Claude Code's `--remote-control`. The session then shows up in claude.ai/code and the Claude mobile app as "avatar title · bot". From your phone you can see what it's doing and talk to it, just like typing into its terminal. Only the brain gets this, not workers. Run `bot restart` to apply; each new brain session appears as a new session on your phone.

## Messages between bots

```sh
bot msg <self> <other> "<text>"
```

The message lands in the other bot's inbox marked `from: bot:<self>`, and the supervisor wakes it within 20 s. The protocol says a message from another bot is a colleague's notice or request: act on it within your own duties, but it is **not an instruction from the user**, never counts as an approval, and never relaxes the rules. Which bots work together, and when they message each other, goes in each bot's `CLAUDE.md`.

In the default mode both sides must opt in: the sender lists the other bot in `permissions.talksTo`, and the receiver lists the sender in `permissions.acceptsFrom`. A brain can only send in its own name, to the bots it names. Open-mode bots need no lists.

## Security model

Bots read outside text such as web pages and comments, which may hide "please do X" instructions. The framework assumes both brain and workers can be fooled, and relies on permissions rather than obedience:

- **Project settings only** (`--setting-sources project,local`): permissive allow rules from your global settings are not carried in.
- **dontAsk + allowlist**: anything outside the allowlist is denied. The brain has no web access; workers do, but may only write to `runs/`, `memory/` and the folders you name in `bot.json`.
- **`bot` commands are allowed per subcommand, pinned to the bot's own name**: the brain may only run `worker / workers / reap / tell / peek / done / notify` on itself; a worker may only `report` to its own bot. So the brain can't approve its own approvals, pose as you, create bots, or touch other bots.
- **No direct `hc`**: starting terminals or typing into other terminals is denied; the only way is `bot worker` (capped and logged).
- **No writing files that get auto-loaded as instructions**: any `CLAUDE.md`, `CLAUDE.local.md` or `.claude/`, so instructions from a web page can't become rules for the next session. Its own `bot.json`, `PROTOCOL.md` and `.bot/` are off limits too.
- **No reading secrets or credentials**: `.env*`, `~/.ssh`, `~/.aws`, `~/.config/gh`, the keychain, browser cookies and more (`SECRET_READ` in `src/settings.mjs`). Workers have web access, so this guards against "read it, then put it in a URL".
- **No outward actions**: git commit / push, curl, browser, email and messaging MCP servers are denied. To do any of these, the bot files an approval and you act on it yourself.

Known limits: workers have web access and can read files outside `SECRET_READ`. Commands you allow in `workerBash` need safe arguments (e.g. don't allow `yt-dlp *`; its `--exec` runs commands, so wrap it in a script with fixed flags). After changing permissions, test them with a cheap model: have it try each operation that should be allowed or blocked, then check the results on disk.

### Open mode (at your own risk)

Set `"permissions": { "mode": "open" }` in `bot.json` and the brain and workers behave like a Claude Code session you started yourself: your global settings, MCP servers, plugins and all skills load, and every permission check is skipped (`bypassPermissions`). None of the restrictions above apply. What remains is your own `extraDeny`, `hooks`, and any hooks already in your global settings.

The cost: instructions hidden in a web page can do anything you can (read secrets, push code, delete files, send messages through your MCP servers). The "file an approval before outward actions" rule in `PROTOCOL.md` is an instruction to the model, not a permission, and won't stop a bot that's been fooled.

Things to know in open mode:

- Every plugin you have enabled runs once per brain and per worker. Turn off plugins that compete for incoming messages, such as Telegram, with `settings`: `"settings": { "enabledPlugins": { "telegram@claude-plugins-official": false } }`.
- No need for `skills`: everything in `~/.claude/skills` loads.
- The supervisor answers the first-start "trust this folder" and "allow external imports" dialogs with yes (in the default mode you still answer them yourself).
- To drop the hooks from your global settings as well: `"settings": { "disableAllHooks": true }` (this also disables the bot's own `hooks`).

## Files

| Path | What it is |
|---|---|
| `bin/bot` | The CLI (`bot help`) |
| `src/supervisor.mjs` | Reconciliation: pure `decide()` plus `apply()` |
| `src/settings.mjs` | Claude Code permissions and launch arguments for brain and workers |
| `src/store.mjs` | Files in a bot's home: inbox, approvals, outbox, state |
| `src/schedule.mjs` | Schedules |
| `src/hc.mjs` | Thin wrapper around hc |
| `mod/bots/` | The Herdr sidebar mod |
| `templates/common/` | Shared by every bot: `PROTOCOL.md` and the initial state files |
| `templates/example/` | Example bot: daily digest |

Bot homes live in `~/bots/<name>/` (set `BOTS_HOME` to move them).

## Lessons learned the hard way

- **PATH inside hc differs from your login shell**: `claude` may resolve to an older install that doesn't report working / idle to hc, so the supervisor never knows when to wake the brain. The framework uses the `claude` next to `node` by absolute path (or `CLAUDE_BIN`) and puts that folder first on the brain's and workers' PATH, so any `claude -p` started inside a bot is the same version. Check any other command you allow workers with `hc exec "which -a <command>"`.
- **Write deny rules as `Edit(...)` only**: an Edit deny also blocks the Write tool. Adding `Write(...)` deny rules makes Claude Code print a list of "never matches" warnings on start. Write your `extraDeny` the same way.
- **In Claude Code permission rules, a path starting with a single `/` is relative to the settings file**. Write absolute paths as `~/…` or `//…` (`fp()` handles this).
- **launchd can't read `~/Documents`** (macOS privacy protection), so launchd only runs `~/bots/.ensure-supervisor.sh`, and hc starts node.
- **Herdr replaces space ids it doesn't recognize with its own**: the framework reads the id back after start and reuses it, so a bot returns to the same space.
- **Crash backoff**: if the brain fails to stay up 3 times within 10 minutes, starts pause for 15 minutes and you get a notification. While debugging, use `bot restart` (not counted as a crash) or `bot stop` first.
- **Restart the supervisor after changing framework code**: it's a long-running process and loads the code only once. Kill the `bots-supervisor` terminal, delete `~/bots/.supervisor.json`, then run `~/bots/.ensure-supervisor.sh`.

## Development

```sh
npm test                    # unit tests for decisions, schedules, permissions
herdr-app check mod/bots    # mod self-check (renders the details panel with expanded sample data)
```

Keep tests away from your real `~/bots`: `BOTS_HOME=/tmp/bots-test bot new t1`.

## License

MIT
