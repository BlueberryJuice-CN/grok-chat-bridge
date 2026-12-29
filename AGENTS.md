# AGENTS.md — AI Maintainer Handover Guide

> This repository is released **as-is / unmaintained (MIT)**. This guide gives AI coding agents and human contributors everything needed to safely understand, verify, and evolve it.

## 1. Repository Layout

- `daemon/server.js` — Main loopback HTTP server (`127.0.0.1`), Hook endpoints (`/v1/hook/<hookToken>/<event>`), message queue & atomic claim state machine, Grok wake lifecycle, long-poll `bridge_wait_reply`, Codex HUD dispatch, single-instance lock, graceful shutdown.
- `daemon/sessions.js` — Read-only scanner for `~/.grok/sessions/**/summary.json` and Grok Desktop `sessions_index.json` (with mtime cache + TTL throttle), alias registration, and desktop↔agent mapping upgrade.
- `daemon/breaker.js` — Dual-layer anti-loop circuit breaker: optional soft cooldown (`breakerLimit` + `breakerCooldownMs`) with preserved cumulative counter (`total_auto_rounds`) and hard limit (`breakerHardLimit`).
- `daemon/codex-hud.js` — Read-only stdio MCP client talking to local `Agent HUD --mcp` (`list_sessions` only) to locate **already-open, idle** Codex Desktop windows, plus official `codex queue --thread <UUID> --message <card> --resume` sender. Never calls anonymous `send_message` or opens closed threads.
- `daemon/store.js` — Atomic JSON persistence (`state.json`, `messages.json`).
- `mcp/server.js` — Stdio MCP server exposing `bridge_list_sessions`, `bridge_claim_alias`, `bridge_send`, `bridge_wait_reply`, `bridge_inbox`.
- `lib/config.js` — Config layering (`defaults < config.json < config.local.json / BRIDGE_CONFIG < env vars`) and auto-detection helpers (`grok`, `grok-app`, `Agent HUD`, Windows system proxy).
- `lib/client.js` — Shared HTTP client and daemon auto-launcher.
- `lib/diff.js` — Minimal LCS line diff generator for plugin install backups.
- `grok-plugin/` — Grok plugin manifest + templates (`.mcp.json.template`, `hooks/hooks.template.json`). Rendered files are gitignored.
- `scripts/` — `setup.js`, `start.js`, `stop.js`, `status.js`, `breaker.js`, `install-plugin.js`, `rollback.js`.
- `tests/` — `unit.js` (157 offline mock assertions), `mock-grok.js`, `mock-hud.js`, `mock-codex.js`, `mcp-client.js`, `acceptance.js`.

## 2. Hard Safety Invariants (Do Not Break)

1. **No private Antigravity APIs**: Never probe/connect to Antigravity Language Server ports, CSRF tokens, or internal desktop RPCs. Keep Antigravity on standard MCP (`bridge_wait_reply` / `bridge_inbox`) or Agent HUD `agy acp`.
2. **No GUI automation**: Never simulate mouse/keyboard input or scrape windows.
3. **No killing external processes**: Never kill Grok, Codex, Antigravity, Agent HUD, or persisted historical `claim_pid`s on startup (Windows PID reuse risk).
4. **Never auto-open closed Codex threads**: In `daemon/codex-hud.js`, `isOpenCodexWindow` must reject entries whose `reason` indicates HUD would open the conversation in Codex Desktop.
5. **No machine-specific hardcoding**: Keep usernames, install paths, proxy ports, tokens, and personal/project names out of tracked files. All runtime state belongs in `data/` / `logs/` / `tmp/` / `config.local.json` (gitignored).
6. **Loopback & auth boundaries**: Keep daemon bound to `127.0.0.1`, require `x-bridge-token` for API routes, and require random path `hookToken` + `application/json` + no `Origin` for hook routes.

## 3. State Machine & Protocol Invariants

- Message states: `queued` → `claimed` → (`queued_in_app` for busy Grok Desktop `--session-send`) → `delivered` | `paused_by_limit` | `failed`.
- Synchronous single-threaded claim prevents duplicate delivery between `Stop` Hook and wake commands.
- `Stop` Hook commits `delivered` only on HTTP response `finish` (rolls back on connection `close`).
- Max **7** `Stop` Hook blocks per Grok turn (native Grok cap is 8 continuations; reserving the 8th lets `Stop` close cleanly and clear `awaiting_continuation`).
- `reason !== "end_turn"` (e.g., `shutdown`) must never block, and must clear `busy`/`awaiting_continuation`.
- Soft cooldown pauses delivery temporarily **without** notifying/aborting active `bridge_wait_reply` waiters; hard pause notifies waiters immediately.
- `waitsForUser: true` or `delivered: null` from Agent HUD must **never** be retried (`delivered_via = 'agent-hud-codex-held'`).

## 4. Verification Commands

Run the full offline suite (no real Grok, Codex, or Agent HUD required):

```bash
npm run test:unit
```

Expected: exit code `0`, `157` passing assertions covering state machine, breaker, Stop hook cap, `queued_in_app` FIFO, CLI stale-busy evidence, desktop upgrades, idempotency, single-instance lock, shutdown/restart recovery, soft cooldown + hard limit (`[Z]`), Codex HUD probe + `codex queue` backoff (`[AA]`), and visible Grok desktop `--session-send` + Antigravity zero-spin (`[AB]`).

## 5. Known Unfixed Backlog (Good First Tasks)

1. Initialize `archived` from `lastScan.byAgent` inside `ensureSession` and set `revived = true` on `UserPromptSubmit` for previously archived desktop sessions on a fresh `state.json`.
2. Filter `s.archived` in `prepareHookStop` / `pickQueuedFor` so a `Stop` hook racing right after archiving never returns a block.
3. Add optional alias migration when Grok Desktop rotates `agentSessionId` under the same `desktop_session_id`.
4. Make `acquireLock` fail closed on unexpected filesystem errors instead of failing open.
5. Guard `clearBusy` on CLI wake exit with a turn/owner token if a new turn started during the 400ms stdout drain window.
