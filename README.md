# grok-chat-bridge

[English](README.md) | [简体中文](README.zh-CN.md)

> **New here?** Full step-by-step install guide: **[INSTALL.md](INSTALL.md)** (English) · **[INSTALL.zh-CN.md](INSTALL.zh-CN.md)** (简体中文).

> **Status: Best-Effort / Dogfooding As-Is (MIT License)**
>
> This project is updated opportunistically as the author uses it day to day (issues/bugs encountered in real usage get fixed and synced here). There is no SLA or formal PR/issue triage — feel free to fork it, adapt it, or hand it directly to your own AI coding agent (see [`AGENTS.md`](AGENTS.md)) to maintain and extend.

A lightweight, loopback-only (`127.0.0.1`) event-driven message bus that connects:

- **Grok Desktop & Grok CLI** sessions (auto-discovers existing desktop sessions via `sessions_index.json` + `~/.grok/sessions/**/summary.json`, delivers visibly via official `grok-app --session-send` when `desktopPreferSessionSend: true` — or `Stop` hook fast-path — with a FIFO `queued_in_app` state machine);
- **Codex Desktop** already-open windows (reads open/idle status via Agent HUD MCP, then delivers via the official **`codex queue --thread <UUID> --message <card> --resume`** CLI — avoids Agent HUD's anonymous `send_message` rejection and **never** opens closed threads);
- **Antigravity** (retrieves messages safely via `bridge_wait_reply` long-lived HTTP wait or `bridge_inbox`, with zero background HUD polling — **never** probes private Antigravity Language Server ports or credentials).

Messages are designed to be **short incremental cards** carrying a `stage` tag and local file path pointers (`files`), instead of pasting large conversation histories between agents.

> **Agent HUD is an optional dependency**: it is only needed for Codex Desktop auto-delivery (and the optional Antigravity `agy acp` idle auto-delivery). Grok↔Grok and Grok↔any-MCP-client paths work without it.

---

## Safety & Compliance Boundaries

- Listens strictly on `127.0.0.1`. Regular API endpoints require a per-runtime random `x-bridge-token` (`data/daemon.json`); hook endpoints embed a random `hookToken` in the path (`/v1/hook/<hookToken>/<event>`) and reject non-loopback requests, non-JSON bodies, and any request carrying an `Origin` header.
- **Zero private/internal API scraping**: Does not read, probe, or connect to Antigravity Language Server ports, CSRF tokens, or internal desktop APIs.
- **Zero GUI automation**: Does not simulate mouse/keyboard events or scrape windows.
- **Zero external process killing**: Never kills Grok, Codex, Antigravity, Agent HUD, or any unrelated process. Startup recovery intentionally avoids signalling persisted `claim_pid`s to prevent Windows PID-reuse accidents.
- **Zero hardcoded machine paths**: Local binary paths, data directories, and optional proxy settings live only in gitignored `config.local.json` or environment variables.

---

## Architecture Overview

```
grok-chat-bridge/
├── daemon/
│   ├── server.js       HTTP bus + Hook endpoints + routing/wake/wait_reply + single-instance lock
│   ├── sessions.js     Read-only scanner for ~/.grok/sessions/**/summary.json & desktop sessions_index.json
│   ├── breaker.js      Dual-layer anti-loop circuit breaker (soft cooldown + hard limit)
│   ├── codex-hud.js    Read-only Agent HUD window probe + official codex queue --resume sender
│   ├── lock.js         Single-instance dataDir lock (atomic hardlink + strict fail-closed)
│   └── store.js        Atomic JSON persistence (state.json / messages.json) + idempotency keys
├── mcp/server.js       Unified MCP stdio server exposing 5 bridge_* tools
├── grok-plugin/        Grok plugin manifest + .mcp.json & hooks templates
├── scripts/            setup / start / stop / status / breaker / install-plugin / rollback
├── lib/                config / client / diff helpers
└── tests/              unit.js (180 offline mock assertions) + acceptance.js + mock-grok.js + mock-hud.js + mock-codex.js
```

---

## Quick Start

Requires **Node.js ≥ 18** (no npm dependencies). Short path:

```bash
git clone https://github.com/BlueberryJuice-CN/grok-chat-bridge.git
cd grok-chat-bridge

# 1) Generate config.local.json (with random hookToken) and render grok-plugin/.mcp.json + hooks/hooks.json
npm run setup

# 2) Start the local bus (127.0.0.1:17890 by default; MCP servers also auto-start it)
npm run start
npm run status

# 3) Stop cleanly (terminates its own wake child processes before requeueing claims)
npm run stop
```

**Full step-by-step guide** (prerequisites, plugin installation, connecting Grok / Codex / Antigravity, troubleshooting): **[INSTALL.md](INSTALL.md)** · **[INSTALL.zh-CN.md](INSTALL.zh-CN.md)**.

### Installing the Grok Plugin (Optional, Global Grok Config)

```bash
# Dry run: prints commands, files to back up, and expected changes without modifying anything
node scripts/install-plugin.js

# Install with automatic backup + line-level diff archived under data/backups/
node scripts/install-plugin.js --yes

# One-command rollback to the latest backup
npm run rollback
```

Existing Grok Desktop sessions need to be reopened/resumed once to load newly installed hooks and MCP tools (though `--session-send` delivery itself works immediately).

### Connecting Codex Desktop (`~/.codex/config.toml`, optional — requires Agent HUD)

```toml
[mcp_servers.grok_chat_bridge]
command = "<path-to-node>"
args = ["<repo-path>/mcp/server.js"]

[mcp_servers.grok_chat_bridge.env]
BRIDGE_ROOT = "<repo-path>"
BRIDGE_CLIENT = "codex"
BRIDGE_SESSION_ID = "codex-main"
```

When `agentHudBin` and `codexBin` are configured (or auto-detected), any queued message addressed to a `client: "codex"` session checks Agent HUD read-only for a matching **already-open, idle** Codex Desktop window and then delivers via the official **`codex queue --thread <UUID> --message <card> --resume`** command (Agent HUD refuses anonymous `send_message` calls from background daemons). Matching order: explicit `hud_session_id` → exact `session_id` → `cwd === project` (tie-broken uniquely by alias/title/model tokens). Busy windows (`running` / `waitingForApproval`) wait with `_nextHudProbeAt` backoff (`codexPollMs`); closed conversations are **never** auto-opened.

### Connecting Antigravity / Any Other MCP Client

Add a user plugin or MCP config entry pointing to `mcp/server.js`:

```json
{
  "mcpServers": {
    "grok_chat_bridge": {
      "command": "<path-to-node>",
      "args": ["<repo-path>/mcp/server.js"],
      "env": {
        "BRIDGE_ROOT": "<repo-path>",
        "BRIDGE_CLIENT": "antigravity",
        "BRIDGE_SESSION_ID": "antigravity-main"
      }
    }
  }
}
```

Do **not** enable any Antigravity private Language Server toggle. Antigravity sessions retrieve queued messages safely via `bridge_wait_reply` (long-lived HTTP wait) or `bridge_inbox` with zero background HUD polling.

---

## MCP Tools

| Tool | Purpose |
| --- | --- |
| `bridge_list_sessions(all?, cwd_filter?)` | List active sessions (`all=true` includes `standby` sessions and forces a disk rescan). |
| `bridge_claim_alias(alias, stage?, status?)` | Bind/append a permanent alias (conflicts return `409 alias_taken`) or toggle `active`/`standby`. |
| `bridge_send(to, text, stage?, files?, require_reply?, wake_standby?, reply_to?)` | Send a short incremental card with local file path pointers and optional explicit `reply_to`. |
| `bridge_wait_reply(msg_id, timeout_s?)` | Block on a local HTTP connection until a reply arrives, pauses (hard limit), fails, or times out. |
| `bridge_inbox(unread_only?)` | Read delivered/pending messages and current circuit-breaker state (`unread_count` is computed before consumption). |

Current session identity is resolved from: explicit `session_id` tool arg → `BRIDGE_SESSION_ID` env → `GROK_SESSION_ID` env.

---

## Dual-Layer Circuit Breaker

Configured in `config.local.json` (or `BRIDGE_BREAKER_LIMIT`, `BRIDGE_BREAKER_COOLDOWN_MS`, `BRIDGE_BREAKER_HARD_LIMIT`):

| Key | Default | Meaning |
| --- | --- | --- |
| `breakerLimit` | `8` | Soft message limit per session pair (counts individual auto deliveries: 1 round-trip = 2). |
| `breakerCooldownMs` | `0` | Optional soft cooldown duration in ms (e.g. `180000` for 3 min). When `> 0` and `breakerHardLimit > breakerLimit`, reaching `breakerLimit` pauses briefly and auto-resumes after cooldown without dropping `bridge_wait_reply` waiters. |
| `breakerHardLimit` | `0` | Optional cumulative hard limit across cooldown cycles (e.g. `60`). Once hit, the pair stays paused until human input (`UserPromptSubmit`) or `node scripts/breaker.js resume <target>`. |

Manage breaker state:

```bash
node scripts/breaker.js list
node scripts/breaker.js resume all
```

---

## Testing

```bash
# Fully offline mock test suite (180 assertions; does not call real Grok, Codex, or Agent HUD)
npm run test:unit
```

`tests/acceptance.js` is an end-to-end script that spawns temporary real Grok CLI sessions in `tmp/` (requires a valid local Grok installation and login; never touches existing work sessions).

---

## Changelog

### v1.1.5
- **Fixed archived desktop session revive on brand-new `state.json`**: `ensureSession()` now initializes `archived` (and keeps `status = "standby"`) from `lastScan.byAgent` and refuses to overwrite `status` for already-archived records on implicit `register`/`session-start`. `handleHookUserPrompt()` marks `archived = false, revived = true` whenever either the existing record or desktop index mapping is archived, preventing subsequent scans from re-archiving the session.
- **Fixed Stop Hook race right after archiving**: `prepareHookStop()` and `pickQueuedFor()` now skip archived sessions (`Stop` returns `{}` immediately), leaving `pump()`'s `target_archived` failure handling unchanged.
- **Fail-closed single-instance lock (`daemon/lock.js`)**: Extracted the dataDir lock into `daemon/lock.js`. Temp-file write failures, non-allowlisted `linkSync` errors, and fallback failures now fail closed with a logged error and non-zero exit (`4`). Only explicit hard-link-unsupported errors (`ENOSYS`/`ENOTSUP`/`EOPNOTSUPP`/`EXDEV`) fall back to `O_EXCL` (`wx`).
- **Tests**: Added `[AE]` offline mock suite covering fresh-state archive revive, post-archive Stop Hook race, mock fs lock failure modes, and a real daemon subprocess refusing to start when `daemon.lock` is blocked (**180** passing assertions).

### v1.1.4
- **Fixed mid-batch breaker truncation in `bridge_inbox`**: Previously, when a single `bridge_inbox` call drained multiple queued messages and hit `breakerLimit` mid-loop, `markDelivered()` immediately called `pausePairMessages()` and turned the remaining unread messages in that very same batch into `paused_by_limit`. `markDelivered()` now accepts `deferPause: true` so `handleInbox()` delivers the entire queued batch cleanly before enforcing breaker pause on subsequent messages.
- **Tests**: Added `[AD]` offline mock suite verifying that draining queued messages across the breaker limit delivers all messages in the batch while still pausing the pair afterwards (**166** passing assertions).

### v1.1.3
- **Auto-fallback & runtime hot-reload for updated binaries (`codex.exe` hash rotation)**: On Windows, Codex Desktop updates rotate the `OpenAI\Codex\bin\<hash>\codex.exe` folder and remove the old one. `lib/config.js` now validates configured paths and env vars with `isFile()` and falls back to auto-detection when stale; `daemon/codex-hud.js` hot-reloads `codexBin` immediately (and `agentHudBin` with a 60s throttle) when a cached path disappears at runtime.
- **No more silent skipping on missing binaries**: When `agentHudBin` or `codexBin` is unavailable, `pump()` logs a 60s-throttled `missing ...` warning and schedules a retry instead of failing silently.
- **Tests**: Added `[AC]` offline mock suite covering stale-path fallback, live hash-folder hot-reload, `disableGrokDetection` isolation, and missing-binary warning logs (**162** passing assertions).

### v1.1.2
- **Fixed Codex delivery (`codex queue --resume`)**: Replaced anonymous Agent HUD `send_message` calls (which Agent HUD rejects from background daemons with *"Agent HUD cannot identify which session is calling"*) with the official OpenAI Codex CLI `codex queue --thread <UUID> --message <card> --resume` command, keeping Agent HUD strictly read-only to confirm the window is already open and `idle`.
- **Fixed HUD probe spin loop**: Added per-session `_nextHudProbeAt` backoff and only re-triggered `pump()` from `finally` after a successful delivery; removed idle HUD polling for Antigravity targets (eliminates ~2 probes/sec log spam).
- **Tests**: Added `tests/mock-codex.js`, recorded `list_sessions` calls in `tests/mock-hud.js`, and verified backoff & zero-spin guarantees (`157` passing offline assertions).

### v1.1.1
- **Visible Grok Desktop delivery (`desktopPreferSessionSend: true`)**: Stop Hook passes through on Grok Desktop sessions and schedules `pump()` 120ms later so messages arrive via official `grok-app --session-send` visibly in the window (fixes turns appearing silently stuck/unresponsive when injected solely via hidden `Stop` hook blocks).
- **Antigravity auto-delivery via Agent HUD (`agy acp`)**: Generalized `daemon/codex-hud.js` and `daemon/server.js` to dispatch queued messages to both `codex` (already-open idle windows) and `antigravity` (`reachable: true` `agy acp` idle sessions) without touching private Language Server APIs. Native Antigravity Desktop windows (`reachable: null`) remain untouched and safely queued.
- **Tests**: Expanded `tests/unit.js` from 152 to **158** offline mock assertions (added `[AB]` suite).

### v1.1.0
- Initial public release with Grok Desktop/CLI bridge, Codex Desktop idle auto-delivery via Agent HUD, dual-layer circuit breaker (soft cooldown + hard limit), and 152 offline mock assertions.

---

## Known Limitations & Unfixed Edge Cases

Published transparently as-is so anyone forking or delegating fixes to an AI agent knows exactly where the sharp edges are:

1. **Same desktop window rotating `agentSessionId`**: When Grok Desktop creates a new internal `agentSessionId` under the same `desktop_session_id`, previously bound `【...】` aliases remain attached to the older `agentSessionId` record rather than migrating automatically (`--session-send` still reaches the desktop window via `desktop_session_id`, while the `Stop` Hook fast-path targets the new `agentSessionId`).
2. **Startup recovery for persisted `claim_pid`**: By design (to avoid Windows PID-reuse killing unrelated applications), startup never signals persisted `claim_pid`s; lingering claims wait until `claim_expires_at` expires.
3. **Antigravity native desktop sessions**: By design (to avoid touching private Language Server APIs), the daemon never pushes unsolicited turns into native Antigravity Desktop windows. Use `bridge_wait_reply` / `bridge_inbox`, or run sessions via `agy acp` / Agent HUD.
4. **Codex auto-delivery scope**: Only delivers automatically to Codex conversations that are **already open in Codex Desktop**, reported `reachable: true` (not requiring Agent HUD to open the conversation), and currently `idle`. Closed threads are never auto-opened; busy threads (`running` / `waitingForApproval`) wait until idle.
5. **Interactive Grok CLI lost `Stop` event**: If an interactive `grok` CLI session (not daemon-spawned) loses a `Stop` hook event, the daemon conservatively refuses to spawn a second concurrent `grok -p -r` process; queued messages wait for the next Hook event or human prompt.

---

## Credits & Inspiration

- **Inspiration & References**: Inspired by [**Agent HUD**](https://agenthud.app) (by [Jazzen Chen (`jazzenchen`)](https://github.com/jazzenchen/agent-hud-open), [Releases](https://github.com/jazzenchen/agent-hud-open/releases), [Install Docs](https://agenthud.app/docs/zh/getting-started/install/), [Bilibili Demo](https://www.bilibili.com/video/BV1Qu4s64E7D/)), and built strictly on top of the official plugin, hook, CLI, and MCP interfaces of **Grok Desktop / CLI**, **OpenAI Codex Desktop**, **Agent HUD**, and **Antigravity**.
- **Authorship**: Requirements, workflow design, and acceptance direction by **BlueberryJuice** (蓝莓汁); core implementation, testing, and iteration built collaboratively by **DeepSeek Harness (Dafeiyu / 大肥鱼)** and **Antigravity (Hakimi / 哈基米)**.

---

## License

[MIT](LICENSE)
