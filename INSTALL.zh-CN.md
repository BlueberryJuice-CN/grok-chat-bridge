# 安装指南（简体中文）

[English](INSTALL.md) | **简体中文** | [返回 README](README.zh-CN.md)

grok-chat-bridge 是一个只监听本机回环（`127.0.0.1`）的事件驱动跨应用消息桥，用来接通：

- **Grok 桌面端 / Grok CLI** 的多个会话
- **Codex 桌面端** 已打开的会话（用 Agent HUD 只读探测 + 官方 `codex queue` 投递）
- **Antigravity 或任何支持 MCP 的客户端**（`bridge_inbox` / `bridge_wait_reply`）

它不是“点一下装进 Grok 就完事”的纯插件，而是 **本地总机（daemon）+ MCP server + Grok 插件壳** 三件套，所以要先 clone 仓库、跑一次本机初始化。

## 1. 你需要先有

| 组件 | 是否必须 | 说明 |
| --- | --- | --- |
| Windows 10/11（PowerShell 可用） | 推荐 | 已在 Windows + Grok 桌面/CLI 实测；macOS / Linux 理论可用，未实测 |
| **Node.js ≥ 18**（`node -v` 确认） | **必须** | 总机、MCP server、全部脚本 |
| **Grok 桌面端 和/或 Grok CLI**（已登录） | 接 Grok 就必须 | 桌面端走 `grok-app --session-send`；CLI 走 `grok -p -r` |
| Git（或直接下载 ZIP 解压） | 推荐 | 拉取仓库 |
| **Agent HUD** | **可选** | **只有** Codex 桌面自动投递、以及 Antigravity `agy acp` 空闲自动投递会用到；Grok↔Grok、Grok↔任意 MCP 客户端都不需要它 |
| Codex 桌面端 + `codex` CLI | 可选 | 只有要接 Codex 时才需要，同时要装 Agent HUD |
| Antigravity 或其他 MCP 客户端 | 可选 | 只要你想要接的那一端支持标准 MCP |

不需要 `npm install`：本项目没有任何 npm 依赖。

## 2. 安装（5 步）

### 第 1 步：clone 仓库

```bash
git clone https://github.com/BlueberryJuice-CN/grok-chat-bridge.git
cd grok-chat-bridge
```

不想用 Git 就点仓库页 **Code → Download ZIP**，解压后进目录。

### 第 2 步：本机初始化

```bash
npm run setup
```

它会生成两个被 `.gitignore` 排除的本机文件：

- `config.local.json`：探测到的本机路径（Grok / Grok 桌面 / 桌面数据目录 / 系统代理 / Node 路径）和**随机 `hookToken`**
- `grok-plugin/.mcp.json` 与 `grok-plugin/hooks/hooks.json`：按本机路径与 token 渲染好的插件配置

如果输出里有 `(未探测到，请配置 …)`，打开 `config.local.json` 补上：

- Grok CLI：`grokBin`（例如 `C:\Users\<你>\.grok\bin\grok.exe`）
- Grok 桌面端：`grokAppBin`（例如 `...\Grok\grok-app.exe`）
- 桌面数据目录：`desktopDataDir`（Windows 默认 `%APPDATA%\grokapp\grok-app\data`）
- 需要代理才能访问 Grok 时：`proxy`（如 `http://127.0.0.1:7890`）；Windows 会自动读取系统代理

改完保存即可，不用重复 setup。只有改了 `port` / `hookToken` / `nodeBin`，或移动了仓库目录，才需要重新 `npm run setup`。

### 第 3 步：把 Grok 插件装进全局 Grok（可选，但用 Grok 就推荐）

这一步会改 `~/.grok` 的全局配置：

```bash
node scripts/install-plugin.js        # 预演：只打印将执行的命令、将备份的文件、预期改动
node scripts/install-plugin.js --yes  # 确认安装：自动备份 + 生成行级 diff
```

- 备份和 diff 存在 `data/backups/plugin-install-<时间戳>/`
- 回滚：`npm run rollback`（恢复 `~/.grok/config.toml` 与 `~/.grok/installed-plugins/registry.json`，并删除那次安装新增的插件副本目录）
- 验证：`grok inspect` 应能看到
  - `Plugins: grok-chat-bridge (user, enabled)  hooks, 1 MCPs`
  - `MCP Servers: bridge (stdio)  plugin: grok-chat-bridge`
- **装之前已经打开的 Grok 桌面会话 / CLI 会话，需要重开或恢复一次**才会加载新 Hooks 与 MCP 工具。

> 这一步同样不需要 Agent HUD。Agent HUD 只在下面“接 Codex 桌面端”时才是必需的。

### 第 4 步：启动总机

```bash
npm run start
npm run status     # 看到 总机: http://127.0.0.1:17890 ... 即正常
npm run stop       # 优雅停止（先结束自己拉起的唤醒子进程）
```

- MCP 子进程启动时也会自动拉起总机；手动 `start` 只是为了确认它先跑起来。
- 运行时数据都在 `data/`（`state.json`、`messages.json`、`daemon.log`、`daemon.json`）。

### 第 5 步：接入你要用的客户端

#### 5.1 Grok 桌面端 / CLI（插件已装好即可）

什么都不用再配，插件同时带 hooks 与 `bridge` MCP server。新开或重开一个 Grok 会话，在对话里对 Grok 说：

```text
调用 bridge_claim_alias，把本会话别名设为 grok-main，状态 active
```

然后让它看看有哪些会话：

```text
调用 bridge_list_sessions
```

给另一个 Grok 会话也设个别名（比如 `grok-work`），就可以互发了：

```text
调用 bridge_send，to="grok-work"，text="你好，收到请用 bridge_send 回复并带上 reply_to"
```

> 也可以把会话标题写成 `【别名】标题`，总机会自动把括号里的词当作别名。

#### 5.2 Codex 桌面端（可选；需要 Agent HUD）

1. 确保 **Agent HUD 正在运行**；`codex` CLI 可被找到（或自动探测，或在 `config.local.json` 填 `agentHudBin` / `codexBin`）。
2. 编辑 `C:\Users\<你>\.codex\config.toml`，追加：

```toml
[mcp_servers.grok_chat_bridge]
command = "<node.exe 的完整路径>"
args = ["<仓库路径>/mcp/server.js"]

[mcp_servers.grok_chat_bridge.env]
BRIDGE_ROOT = "<仓库路径>"
BRIDGE_CLIENT = "codex"
BRIDGE_SESSION_ID = "codex-main"
```

3. 重启 Codex（或新开会话），对它说：`调用 bridge_claim_alias，把本会话别名设为 codex-main，状态 active`。
4. 行为说明：总机只会向 **已在 Codex 桌面端打开**、Agent HUD 标记为已开且 `idle` 的窗口投递（通过官方 `codex queue --thread <UUID> --message <卡片> --resume`）；**不会自动打开**未开的对话；忙时等待空闲后再投递。
5. 没装 Agent HUD 时：发给 Codex 的消息会留在队列里，`data/daemon.log` 会 60 秒节流地提示 `missing agentHudBin`，不影响其它功能。

#### 5.3 Antigravity / 任意其它 MCP 客户端

在客户端的 MCP 配置（JSON）里加一个 stdio server：

```json
{
  "mcpServers": {
    "grok_chat_bridge": {
      "command": "<node.exe 的完整路径>",
      "args": ["<仓库路径>/mcp/server.js"],
      "env": {
        "BRIDGE_ROOT": "<仓库路径>",
        "BRIDGE_CLIENT": "antigravity",
        "BRIDGE_SESSION_ID": "antigravity-main"
      }
    }
  }
}
```

重启客户端后，让它调用 `bridge_claim_alias`（别名 `antigravity-main`）与 `bridge_inbox` / `bridge_wait_reply`。

- **不要**打开 Antigravity 任何私有 Language Server 开关。
- Antigravity 原生桌面窗口不会被主动注入新回合；请靠 MCP 的 `bridge_inbox` / `bridge_wait_reply` 收信，或者（可选）用 Agent HUD 的 `agy acp` 会话获得空闲自动投递。

## 3. 验证安装

```bash
npm run status      # 总机在线，列出当前会话
npm run test:unit   # 全部离线 mock 单测（166 项断言），不调用真实 Grok / Codex / HUD
```

在 Grok 里 `grok inspect` 能看到 `grok-chat-bridge` 插件和 `bridge` MCP server 即插件加载成功；再按 5.1 让两个会话互相 `bridge_send` 一条消息即可确认链路。

## 4. 常见配置（`config.local.json`）

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `port` | `17890` | 总机端口（只监听 `127.0.0.1`） |
| `hookToken` | 自动生成 | Hook 端点路径里的随机令牌；改了之后要重装插件 |
| `grokBin` | 自动探测 | Grok CLI 可执行文件 |
| `grokAppBin` | 自动探测 | Grok 桌面端 `grok-app(.exe)` |
| `desktopDataDir` | 自动探测 | Grok 桌面数据目录（读 `sessions_index.json`） |
| `nodeBin` | 当前 Node | 写进生成的 `.mcp.json`；换了 Node 要重新 setup + 重装插件 |
| `proxy` | 系统代理 | 给 `grok` CLI 子进程用的代理 |
| `agentHudBin` | 自动探测 | 可选；Agent HUD 可执行文件（仅 Codex / `agy acp` 投递需要） |
| `codexBin` | 自动探测 | 可选；`codex` CLI（仅 Codex 投递需要） |
| `desktopPreferSessionSend` | `true` | Grok 桌面端优先走可见的 `--session-send` |
| `breakerLimit` | `8` | 同一对会话的自动投递软上限（一问一答 = 2） |
| `breakerCooldownMs` / `breakerHardLimit` | `0` | 可选：软冷却时长 / 累计硬刹车 |
| `defaultWaitTimeoutS` | `60` | `bridge_wait_reply` 默认等待秒数（最大 `600`） |

常用环境变量覆盖：`BRIDGE_CONFIG`（配置文件路径）、`BRIDGE_PORT`、`BRIDGE_GROK_BIN`、`BRIDGE_GROK_APP_BIN`、`BRIDGE_GROK_HOME`、`BRIDGE_DESKTOP_DATA_DIR`、`BRIDGE_AGENT_HUD_BIN`、`BRIDGE_CODEX_BIN`、`BRIDGE_PROXY`、`BRIDGE_NODE_BIN`、`BRIDGE_DATA_DIR`。

## 5. 更新、迁移与卸载

- **更新**：`git pull` →（若 `port` / `hookToken` / `nodeBin` 或仓库位置变了：`npm run setup`）→ `node scripts/install-plugin.js --yes` → `npm run stop` → `npm run start`。
- **移动仓库或换 Node**：重跑 `npm run setup` 再重装插件（已安装插件里的 `.mcp.json` 写的是绝对路径）。
- **卸载**：
  1. `npm run stop`
  2. `npm run rollback`（撤销最近一次 Grok 插件安装）
  3. 手动删掉 Codex `config.toml` 与各 MCP 客户端里的 `grok_chat_bridge` 条目
  4. 删除整个仓库目录即可（`config.local.json`、`data/` 都在其中；本项目从不改 Grok 的会话内容）

## 6. 常见问题

- **`未探测到 Grok CLI/桌面`** → 在 `config.local.json` 填 `grokBin` / `grokAppBin` 保存即可。
- **装了插件，但当前 Grok 窗口里没有 `bridge_*` 工具** → 这个会话是在装之前开的；重开 / 恢复一次，或重启 Grok。
- **日志里 `missing agentHudBin` / `missing codexBin`** → 只影响 Codex 自动投递。不用 Codex 就忽略；要用就安装 Agent HUD 并在 `config.local.json` 填路径。
- **端口被占用** → 改 `config.local.json` 的 `port`，然后 `npm run setup` + `node scripts/install-plugin.js --yes` 让 Hook URL 更新，再 `npm run stop && npm run start`。
- **发给交互式 Grok CLI 的消息一直排着** → 如果它丢了 Stop Hook，总机为了避免并发操作同一会话会保守等待（不会偷偷另起第二个 `grok -p -r`）。在该会话里再说一句话，或重开该会话即可继续。
- **Codex 一直没收到** → 确认 Agent HUD 在运行、Codex 里那个对话窗口已打开且空闲；未打开过的对话不会被自动打开。
- **Antigravity 没动静** → 原生桌面窗口不主动推送；请让它调用 `bridge_inbox` / `bridge_wait_reply`（或用 Agent HUD 的 `agy acp`）。
- **想完全重来** → `npm run stop`，删掉 `config.local.json` 后重新 `npm run setup`（`hookToken` 会变，要重装一次插件）。

更多细节见 [README.zh-CN.md](README.zh-CN.md)；给 AI 维护者的交接说明见 [AGENTS.md](AGENTS.md)。
