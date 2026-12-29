# Installation Guide (English)

**English** | [简体中文](INSTALL.zh-CN.md) | [Back to README](README.md)

grok-chat-bridge is a loopback-only (`127.0.0.1`), event-driven message bridge that connects:

- multiple **Grok Desktop / Grok CLI** sessions,
- **already-open Codex Desktop** sessions (read-only discovery via Agent HUD + official `codex queue` delivery),
- **Antigravity or any MCP-capable client** (`bridge_inbox` / `bridge_wait_reply`).

It is not a "click once inside Grok" plugin: it is a **local daemon + MCP server + Grok plugin wrapper** trio. You need to clone the repo and run a one-time local setup.

## 1. What you need

| Component | Required? | Notes |
| --- | --- | --- |
| Windows 10/11 with PowerShell | Recommended | Tested on Windows with Grok Desktop/CLI; macOS/Linux should work in theory but is untested |
| **Node.js ≥ 18** (check `node -v`) | **Yes** | Daemon, MCP server, all scripts |
| **Grok Desktop and/or Grok CLI** (signed in) | Required to talk to Grok | Desktop uses `grok-app --session-send`; CLI uses `grok -p -r` |
| Git (or download the ZIP) | Recommended | Fetching the repo |
| **Agent HUD** | **Optional** | Only needed for Codex Desktop auto-delivery and optional Antigravity `agy acp` auto-delivery. Grok↔Grok and Grok↔MCP-client paths work without it |
| Codex Desktop + `codex` CLI | Optional | Only if you want to connect Codex (Agent HUD is also required for that path) |
| Antigravity or another MCP client | Optional | Any client that speaks standard MCP |

No `npm install` is needed: this project has no npm dependencies.

## 2. Install in 5 steps

### Step 1: clone the repo

```bash
git clone https://github.com/BlueberryJuice-CN/grok-chat-bridge.git
cd grok-chat-bridge
```

No Git? Use **Code → Download ZIP** on the repo page and extract it.

### Step 2: local setup

```bash
npm run setup
```

This creates two machine-local, gitignored files:

- `config.local.json` — detected local paths (Grok / Grok Desktop / desktop data dir / system proxy / Node path) and a **random `hookToken`**
- `grok-plugin/.mcp.json` and `grok-plugin/hooks/hooks.json` — plugin config rendered from your local paths and token

If the output says `(未探测到，请配置 …)` ("not detected, please configure …"), edit `config.local.json`:

- Grok CLI: `grokBin` (e.g. `C:\Users\<you>\.grok\bin\grok.exe`)
- Grok Desktop: `grokAppBin` (e.g. `...\Grok\grok-app.exe`)
- Desktop data dir: `desktopDataDir` (Windows default: `%APPDATA%\grokapp\grok-app\data`)
- Proxy for Grok: `proxy` (e.g. `http://127.0.0.1:7890`); on Windows the system proxy is auto-detected

Save the file; no need to re-run setup. Re-run `npm run setup` only if you change `port` / `hookToken` / `nodeBin` or move the repo directory.

### Step 3: install the Grok plugin globally (optional, recommended for Grok users)

This step modifies your global `~/.grok` config:

```bash
node scripts/install-plugin.js        # dry run: prints the command, files to back up, expected changes
node scripts/install-plugin.js --yes  # install with automatic backup + line-level diff
```

- Backup and diff go to `data/backups/plugin-install-<timestamp>/`
- Rollback: `npm run rollback` (restores `~/.grok/config.toml` and `~/.grok/installed-plugins/registry.json`, and removes the plugin copy created by that install)
- Verify with `grok inspect`:
  - `Plugins: grok-chat-bridge (user, enabled)  hooks, 1 MCPs`
  - `MCP Servers: bridge (stdio)  plugin: grok-chat-bridge`
- **Grok Desktop / CLI sessions that were already open before installing must be reopened or resumed once** to load the new hooks and MCP tools.

> Agent HUD is not needed for this step either. It is only required for the Codex Desktop path below.

### Step 4: start the bus

```bash
npm run start
npm run status     # should show 总机: http://127.0.0.1:17890 ...
npm run stop       # graceful stop (terminates its own wake child processes first)
```

- The daemon is also auto-started by the MCP server when a client launches it; running `start` manually just confirms it is up.
- Runtime data lives in `data/` (`state.json`, `messages.json`, `daemon.log`, `daemon.json`).

### Step 5: connect clients

#### 5.1 Grok Desktop / CLI (plugin installed)

Nothing else to configure: the plugin ships both hooks and the `bridge` MCP server. Open or reopen a Grok session and tell Grok:

```text
Call bridge_claim_alias to set this session's alias to grok-main, status active.
```

Then list sessions:

```text
Call bridge_list_sessions.
```

Give another Grok session an alias too (e.g. `grok-work`), and send a message:

```text
Call bridge_send with to="grok-work" and text="Hi — please reply with bridge_send and pass reply_to".
```

> You can also name a session title `【alias】Title`; the bridge picks up the bracketed alias automatically.

#### 5.2 Codex Desktop (optional; requires Agent HUD)

1. Make sure **Agent HUD is running** and the `codex` CLI is found (auto-detected, or set `agentHudBin` / `codexBin` in `config.local.json`).
2. Add this to `C:\Users\<you>\.codex\config.toml`:

```toml
[mcp_servers.grok_chat_bridge]
command = "<full path to node.exe>"
args = ["<repo path>/mcp/server.js"]

[mcp_servers.grok_chat_bridge.env]
BRIDGE_ROOT = "<repo path>"
BRIDGE_CLIENT = "codex"
BRIDGE_SESSION_ID = "codex-main"
```

3. Restart Codex (or start a new session) and tell it: `Call bridge_claim_alias to set this session's alias to codex-main, status active.`
4. Behaviour: the bridge only delivers to Codex Desktop windows that are **already open** and reported `idle` by Agent HUD (via the official `codex queue --thread <UUID> --message <card> --resume`). It **never opens** closed conversations; busy windows wait until idle.
5. Without Agent HUD: messages addressed to Codex stay queued, and `data/daemon.log` logs `missing agentHudBin` (throttled to once per 60 s). Everything else keeps working.

#### 5.3 Antigravity / any other MCP client

Add a stdio server to the client's MCP config:

```json
{
  "mcpServers": {
    "grok_chat_bridge": {
      "command": "<full path to node.exe>",
      "args": ["<repo path>/mcp/server.js"],
      "env": {
        "BRIDGE_ROOT": "<repo path>",
        "BRIDGE_CLIENT": "antigravity",
        "BRIDGE_SESSION_ID": "antigravity-main"
      }
    }
  }
}
```

Restart the client, then have it call `bridge_claim_alias` (alias `antigravity-main`) and use `bridge_inbox` / `bridge_wait_reply` to receive messages.

- Do **not** enable any Antigravity private Language Server toggle.
- Native Antigravity desktop windows are never injected with new turns; receive via MCP `bridge_inbox` / `bridge_wait_reply`, or (optionally) run an Agent HUD `agy acp` session for idle auto-delivery.

## 3. Verify the install

```bash
npm run status      # bus is up and lists sessions
npm run test:unit   # fully offline mock suite (166 assertions); no real Grok / Codex / HUD needed
```

In Grok, `grok inspect` showing the `grok-chat-bridge` plugin and the `bridge` MCP server means the plugin loaded. Then set aliases on two sessions (5.1) and have one `bridge_send` a message to the other.

## 4. Common configuration (`config.local.json`)

| Key | Default | Notes |
| --- | --- | --- |
| `port` | `17890` | Daemon port (loopback `127.0.0.1` only) |
| `hookToken` | random | Token embedded in hook URLs; changing it requires reinstalling the plugin |
| `grokBin` | auto-detected | Grok CLI executable |
| `grokAppBin` | auto-detected | Grok Desktop `grok-app(.exe)` |
| `desktopDataDir` | auto-detected | Grok Desktop data dir (reads `sessions_index.json`) |
| `nodeBin` | current Node | Written into the generated `.mcp.json`; changing Node means re-running setup + reinstalling the plugin |
| `proxy` | system proxy | Proxy passed to `grok` CLI child processes |
| `agentHudBin` | auto-detected | Optional; Agent HUD executable (only for Codex / `agy acp` delivery) |
| `codexBin` | auto-detected | Optional; `codex` CLI (only for Codex delivery) |
| `desktopPreferSessionSend` | `true` | Prefer the visible `--session-send` for Grok Desktop |
| `breakerLimit` | `8` | Soft auto-delivery cap per session pair (one round trip = 2) |
| `breakerCooldownMs` / `breakerHardLimit` | `0` | Optional soft cooldown / cumulative hard stop |
| `defaultWaitTimeoutS` | `60` | Default `bridge_wait_reply` timeout in seconds (max `600`) |

Common environment overrides: `BRIDGE_CONFIG` (config file path), `BRIDGE_PORT`, `BRIDGE_GROK_BIN`, `BRIDGE_GROK_APP_BIN`, `BRIDGE_GROK_HOME`, `BRIDGE_DESKTOP_DATA_DIR`, `BRIDGE_AGENT_HUD_BIN`, `BRIDGE_CODEX_BIN`, `BRIDGE_PROXY`, `BRIDGE_NODE_BIN`, `BRIDGE_DATA_DIR`.

## 5. Update, move, uninstall

- **Update**: `git pull` → (if `port` / `hookToken` / `nodeBin` or the repo path changed: `npm run setup`) → `node scripts/install-plugin.js --yes` → `npm run stop` → `npm run start`.
- **Moved the repo or changed Node**: re-run `npm run setup` and reinstall the plugin (the installed plugin's `.mcp.json` contains absolute paths).
- **Uninstall**:
  1. `npm run stop`
  2. `npm run rollback` (undo the latest Grok plugin install)
  3. Remove the `grok_chat_bridge` entries from Codex `config.toml` and any other MCP client config
  4. Delete the repo directory (`config.local.json` and `data/` live inside it; the project never modifies Grok session contents)

## 6. Troubleshooting

- **`未探测到 Grok CLI/桌面` (Grok CLI/Desktop not detected)** → set `grokBin` / `grokAppBin` in `config.local.json` and save.
- **Plugin installed but the current Grok window has no `bridge_*` tools** → the session was opened before installation; reopen/resume it, or restart Grok.
- **`missing agentHudBin` / `missing codexBin` in the log** → this only affects Codex auto-delivery. Ignore it if you do not use Codex; otherwise install Agent HUD and set the paths in `config.local.json`.
- **Port already in use** → change `port` in `config.local.json`, then `npm run setup` + `node scripts/install-plugin.js --yes` (to refresh the hook URL), then `npm run stop && npm run start`.
- **Messages to an interactive Grok CLI stay queued** → if that session lost a Stop hook, the bridge conservatively waits instead of launching a second concurrent `grok -p -r`. Send another message in that session, or reopen it.
- **Codex never receives anything** → check that Agent HUD is running and that the Codex conversation window is open and idle; closed threads are never auto-opened.
- **Antigravity stays silent** → native desktop windows are not pushed to; have it call `bridge_inbox` / `bridge_wait_reply` (or use an Agent HUD `agy acp` session).
- **Start over** → `npm run stop`, delete `config.local.json`, run `npm run setup` again (the `hookToken` changes, so reinstall the plugin).

For more details see [README.md](README.md); for the AI-maintainer handover guide see [AGENTS.md](AGENTS.md).
