# grok-chat-bridge

[English](README.md) | [简体中文](README.zh-CN.md)

> **第一次安装？** 一步步的安装说明看 **[INSTALL.zh-CN.md](INSTALL.zh-CN.md)** · **[English](INSTALL.md)**。

> **状态说明：自用边用边修 / 按现状开源（MIT 协议）**
>
> 本项目目前在日常使用中**边用边修**，遇到实际反馈的问题会顺手修复并同步到这里；不承诺长期 SLA 或逐条处理 Issue / PR。欢迎直接 Fork 接手，或把本仓库交给你的 AI 编程助手（参考 [`AGENTS.md`](AGENTS.md)）自行维护和扩展。

一个轻量级、仅监听本机回环（`127.0.0.1`）的事件驱动跨应用/跨会话消息总线，用来打通：

- **Grok 桌面端与 CLI** 会话（只读扫描 `sessions_index.json` 与 `~/.grok/sessions/**/summary.json` 免重建导入老会话；开启 `desktopPreferSessionSend: true` 后桌面端优先通过官方 `grok-app --session-send` 可见进窗，带 FIFO `queued_in_app` 状态机防乱序）；
- **Codex 桌面端** 已打开窗口（用 Agent HUD 只读确认窗口已开且 `idle` 空闲，再通过官方 **`codex queue --thread <UUID> --message <card> --resume`** 投递——避开 Agent HUD 拒绝匿名 `send_message` 的限制，且**绝不**打开未开对话）；
- **Antigravity**（通过 `bridge_wait_reply` 长连接事件等回执或 `bridge_inbox` 安全收信，零后台 HUD 空转探测，**绝不**探测或调用任何 Antigravity 私有 Language Server 端口与凭证）。

消息只传**精简增量短卡片**（携带 `stage` 标签和本地文件路径指针 `files`），不搬运大段历史上下文。

> **Agent HUD 是可选依赖**：只有「Codex 桌面端自动投递」和可选的 Antigravity `agy acp` 空闲自动投递会用到它；Grok↔Grok、Grok↔任意 MCP 客户端都不需要安装 Agent HUD。

---

## 安全与合规边界

- 仅监听 `127.0.0.1`。普通 API 需运行时随机 `x-bridge-token`（`data/daemon.json`）；Hook 端点在路径中内嵌随机 `hookToken`（`/v1/hook/<hookToken>/<event>`），拒绝非回环请求、非 JSON 请求体和带 `Origin` 头的请求。
- **不碰任何私有接口**：不读取、不扫描、不连接 Antigravity Language Server 端口、CSRF Token 或桌面端私有 API。
- **不模拟键鼠**：不操作桌面窗口、不做 OCR 点击。
- **不杀外部进程**：绝不结束 Grok、Codex、Antigravity、Agent HUD 等任何其他进程；启动恢复也不会向历史 `claim_pid` 发信号（避免 Windows PID 复用误杀）。
- **零本机路径硬编码**：所有本机可执行文件路径、数据目录、可选代理均放在已加入 `.gitignore` 的 `config.local.json` 或环境变量中。

---

## 目录结构

```
grok-chat-bridge/
├── daemon/
│   ├── server.js       HTTP 总机 + Hook 端点 + 路由/唤醒/长连接等待/单实例锁
│   ├── sessions.js     只读扫描 ~/.grok/sessions/**/summary.json 与桌面 sessions_index.json
│   ├── breaker.js      双层防死循环熔断器（软冷却自动续发 + 累计硬刹车）
│   ├── codex-hud.js    Agent HUD 只读查窗 + 官方 codex queue --resume 投递
│   ├── lock.js         dataDir 单实例锁（原子硬链接 + 严格 fail-closed）
│   └── store.js        state.json / messages.json 原子落盘 + 幂等键
├── mcp/server.js       统一 MCP stdio server（5 个 bridge_* 工具）
├── grok-plugin/        Grok 插件清单 + .mcp.json / hooks 模板
├── scripts/            setup / start / stop / status / breaker / install-plugin / rollback
├── lib/                config / client / diff 工具
└── tests/              unit.js（180 项全离线 mock 断言）+ acceptance.js + mock-grok.js + mock-hud.js + mock-codex.js
```

---

## 快速开始

需要 **Node.js ≥ 18**（没有 npm 依赖）。最短路径：

```bash
git clone https://github.com/BlueberryJuice-CN/grok-chat-bridge.git
cd grok-chat-bridge

# 1) 生成 config.local.json（含随机 hookToken）并渲染 grok-plugin/.mcp.json 与 hooks/hooks.json
npm run setup

# 2) 启动总机（默认 127.0.0.1:17890；MCP 子进程启动时也会自动拉起）
npm run start
npm run status

# 3) 优雅停止（先结束自己拉起的唤醒子进程，再回收未完成认领）
npm run stop
```

**完整安装说明**（前置条件、插件安装、接 Grok / Codex / Antigravity、常见问题）：**[INSTALL.zh-CN.md](INSTALL.zh-CN.md)** · **[English](INSTALL.md)**。

### 安装 Grok 插件（可选，修改全局 Grok 配置）

```bash
# 预演：只打印将要执行的命令、备份的文件与预期改动，不写入
node scripts/install-plugin.js

# 真正安装（自动备份原文件并生成行级 diff 到 data/backups/）
node scripts/install-plugin.js --yes

# 一键回滚到最近一次备份
npm run rollback
```

安装前已经打开着的 Grok 桌面会话需重开或恢复一次才会加载新 Hooks 和 MCP 工具（`--session-send` 唤醒本身不依赖加载插件）。

### 接入 Codex 桌面端（可选；需要 Agent HUD，写入 `~/.codex/config.toml`）

```toml
[mcp_servers.grok_chat_bridge]
command = "<node 路径>"
args = ["<仓库路径>/mcp/server.js"]

[mcp_servers.grok_chat_bridge.env]
BRIDGE_ROOT = "<仓库路径>"
BRIDGE_CLIENT = "codex"
BRIDGE_SESSION_ID = "codex-main"
```

配置好 `agentHudBin` 与 `codexBin`（或自动探测）后，队列里发给任意 `client: "codex"` 会话的消息会先只读调用 Agent HUD 确认存在匹配的 **已打开且空闲** 的 Codex 桌面窗口，再通过官方 **`codex queue --thread <UUID> --message <card> --resume`** 送入（因为 Agent HUD 会拒绝后台匿名进程调用 `send_message`）。匹配顺序：显式 `hud_session_id` → 精确 `session_id` → `cwd === project`（同项目多窗按别名/标题/模型词段唯一命中）。忙时（`running` / `waitingForApproval`）带 `_nextHudProbeAt` 退避等待；未打开的对话**绝不**自动打开。

### 接入 Antigravity 或其他 MCP 客户端

在客户端插件或 MCP 配置中添加指向 `mcp/server.js` 的 stdio server：

```json
{
  "mcpServers": {
    "grok_chat_bridge": {
      "command": "<node 路径>",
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

请**不要**开启任何 Antigravity 私有 Language Server 开关。Antigravity 会话通过 `bridge_wait_reply`（长连接等待回执）或 `bridge_inbox` 安全收信，后台不再对其空转探测 HUD。

---

## MCP 工具

| 工具 | 作用 |
| --- | --- |
| `bridge_list_sessions(all?, cwd_filter?)` | 列出活跃会话（`all=true` 显示含 `standby` 在内的全部会话并补扫 Grok 磁盘）。 |
| `bridge_claim_alias(alias, stage?, status?)` | 绑定/追加永久别名（冲突返回 `409 alias_taken`），或切换 `active`/`standby`。 |
| `bridge_send(to, text, stage?, files?, require_reply?, wake_standby?, reply_to?)` | 投递短消息卡片（支持本地文件路径指针和显式 `reply_to`）。 |
| `bridge_wait_reply(msg_id, timeout_s?)` | HTTP 长连接阻塞等回执，直到回复到达、硬熔断暂停、失败或超时。 |
| `bridge_inbox(unread_only?)` | 读取消息与熔断状态（`unread_count` 在消费前统计）。 |

当前会话 ID 解析顺序：工具参数 `session_id` → 环境变量 `BRIDGE_SESSION_ID` → 环境变量 `GROK_SESSION_ID`。

---

## 双层熔断器

可在 `config.local.json`（或环境变量 `BRIDGE_BREAKER_LIMIT`、`BRIDGE_BREAKER_COOLDOWN_MS`、`BRIDGE_BREAKER_HARD_LIMIT`）中配置：

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `breakerLimit` | `8` | 每对会话的软上限（按单条自动投递计数：一问一答 = 2）。 |
| `breakerCooldownMs` | `0` | 可选软冷却时长（毫秒，如 `180000` = 3 分钟）。当 `> 0` 且 `breakerHardLimit > breakerLimit` 时，满 `breakerLimit` 后暂歇并在到期后自动放行；冷却期内不打断 `bridge_wait_reply` 等待。 |
| `breakerHardLimit` | `0` | 可选跨冷却累计硬上限（如 `60`）。触顶后彻底暂停，直到人工插话（`UserPromptSubmit`）或执行 `node scripts/breaker.js resume <target>`。 |

管理命令：

```bash
node scripts/breaker.js list
node scripts/breaker.js resume all
```

---

## 测试

```bash
# 全离线 mock 单元/集成测试（180 项断言，不调用真实 Grok / Codex / Agent HUD）
npm run test:unit
```

`tests/acceptance.js` 为端到端实测脚本，会在 `tmp/` 下创建临时真实 Grok CLI 会话（需要本机已安装并登录 Grok；不会改动已有工作会话）。

---

## 更新记录

### v1.1.5
- **修复全新 `state.json` 下归档桌面会话首次 `UserPromptSubmit` 未置 `revived`**：`ensureSession()` 新建记录时改用 `lastScan.byAgent` 的 `archived` 初始化并保持 `status="standby"`，且隐式 `register`/`session-start` 不再覆写已归档会话状态；`handleHookUserPrompt()` 只要现有记录或桌面索引映射为 `archived` 即置 `archived=false, revived=true`，后续扫盘不再反复归档。
- **修复刚归档瞬间的 Stop Hook 竞态**：`prepareHookStop()` 与 `pickQueuedFor()` 遇到 `s.archived` 直接放行（返回 `{}` / `null`），`pump()` 原有的 `target_archived` 失败逻辑不变。
- **单实例锁改为严格 fail-closed（`daemon/lock.js`）**：抽出独立锁模块，临时文件写失败、非白名单 `linkSync` 错误、以及 fallback 建锁失败均记录日志并非零退出（`4`）；仅明确“不支持硬链接”的错误码（`ENOSYS`/`ENOTSUP`/`EOPNOTSUPP`/`EXDEV`）退化到 `O_EXCL`（`wx`）。
- **测试**：新增 `[AE]` 离线单测覆盖上述 3 条及真实子进程锁失败非零退出（共 **180 项**离线断言通过）。

### v1.1.4
- **修复 `bridge_inbox` 批量收信撞熔断上限时中途截断同一批消息**：此前一次 `bridge_inbox` 拉取多条积压信并在循环中途撞满 `breakerLimit` 时，`markDelivered()` 会立刻调用 `pausePairMessages()`，把同一批还没遍历完的最新信当场改成 `paused_by_limit`。现已为 `markDelivered()` 增加 `deferPause: true`，由 `handleInbox()` 整批取完后再对后续消息生效熔断。
- **测试**：新增 `[AD]` 测试段，校验一次收信跨过熔断线时整批全部送达且随后正确进入熔断状态（共 **166 项**全离线 mock 断言通过）。

### v1.1.3
- **Codex 更新换哈希目录后自动回退与运行时热切换**：Codex 桌面端每次更新重启会更换 `OpenAI\Codex\bin\<hash>\codex.exe` 目录并删除旧目录。现已在 `lib/config.js` 对配置路径和环境变量增加 `isFile()` 校验与失效自动重探，并在 `daemon/codex-hud.js` 支持运行期间路径失效时热切换到新版 `codex.exe`（`agentHudBin` 带 60 秒节流重探）。
- **缺失可执行文件不再静默跳过**：`pump()` 发现缺少 `agentHudBin` 或 `codexBin` 时写入 60 秒节流告警日志（`missing ...`）并定时重试，方便排查且能在更新完成几秒后自动恢复。
- **测试**：新增 `[AC]` 测试段（旧路径失效回退、运行时热切、`disableGrokDetection` 隔离、缺 `codexBin` 告警日志），共 **162 项**全离线 mock 断言通过。

### v1.1.2
- **修复 Codex 自动投递失败（改走官方 `codex queue --resume`）**：Agent HUD 会拒绝后台匿名进程调用 `send_message`（报错「认不出是哪个会话在调用，不发匿名消息」）；现改为仅用 Agent HUD 只读确认窗口已开且空闲，真正投递走官方 `codex queue --thread <UUID> --message <card> --resume`。
- **修复 HUD 高频刷屏死循环**：增加 `_nextHudProbeAt` 退避时间戳，`finally` 仅在投递成功时重调 `pump()`，并移除对 Antigravity 目标的后台 HUD 空转探测。
- **测试**：新增 `tests/mock-codex.js`，在 `tests/mock-hud.js` 记录 `list_sessions` 次数，校验退避防刷屏与零空转保证（**157 项**离线断言全过）。

### v1.1.1
- **Grok 桌面端改用可见 `--session-send` 优先（`desktopPreferSessionSend: true`）**：桌面端 `Stop` Hook 不再隐身 `block` 吞信，放行当前回合 120ms 后由总机统一走官方 `grok-app --session-send` 可见进窗，修复界面看起来没反应的问题。
- **Antigravity 接通 Agent HUD（`agy acp`）空闲自动投递**：通用化 `daemon/codex-hud.js` 与 `daemon/server.js`，同时支持 `codex`（已开且空闲窗口）和 `antigravity`（`reachable: true` 的 `agy acp` 空闲会话）；原生 Antigravity 桌面窗（`reachable: null`）保持零侵入并安全留在队列。
- **单测扩充**：`tests/unit.js` 新增 `[AB]` 测试段，由 152 项增至 **158 项**全离线 mock 断言。

### v1.1.0
- 首次开源发布：Grok 桌面/CLI 桥接、Codex 桌面已开窗口空闲自动投递（经 Agent HUD）、双层熔断（软冷却 + 硬刹车）、152 项离线单测。

---

## 已知局限与未修的边缘项

按现状坦诚列出，方便 Fork 或交给 AI 接手修复：

1. **同一桌面窗口轮换 `agentSessionId`**：当 Grok 桌面端在同一个 `desktop_session_id` 下切出新的内部 `agentSessionId` 时，旧的 `【...】` 别名仍留在旧记录上不会自动迁移（`--session-send` 仍能靠 `desktop_session_id` 送到窗口，但 `Stop` Hook 快速认领只认新 `agentSessionId`）。
2. **重启恢复不向旧 `claim_pid` 发信号**：为避免 Windows PID 复用误杀无关程序，总机启动时按设计不会 SIGTERM 历史 `claim_pid`，遗留 `claimed` 会等 `claim_expires_at` 租约自然过期回收。
3. **Antigravity 桌面原生会话不主动推流**：按设计（严禁触碰私有 Language Server API），总机不会向原生 Antigravity 桌面窗口主动注入新回合；请使用 `bridge_wait_reply` / `bridge_inbox`，或通过 `agy acp` / Agent HUD 运行会话。
4. **Codex 自动投递范围**：仅自动投递给 **已在 Codex 桌面端打开**、Agent HUD 标记 `reachable: true`（非“会在桌面版里打开”的未开对话）且当前处于 `idle` 空闲态的窗口。未开对话绝不自动打开，忙时（`running` / `waitingForApproval`）等待空闲后投递。
5. **交互式 Grok CLI 丢 Stop 事件**：非总机拉起的交互式 `grok` CLI 会话如果丢失一次 `Stop` Hook，总机保守拒绝另开第二个并发 `grok -p -r` 进程，队列消息会等待下一次 Hook 或人工输入。

---

## 灵感参考与致谢

- **参考与灵感来源**：跨应用/跨会话协同思路参考了 [**Agent HUD**](https://agenthud.app)（作者 [Jazzen Chen (`jazzenchen`)](https://github.com/jazzenchen/agent-hud-open)，[下载与发布页](https://github.com/jazzenchen/agent-hud-open/releases) · [中文安装文档](https://agenthud.app/docs/zh/getting-started/install/) · [B 站介绍视频](https://www.bilibili.com/video/BV1Qu4s64E7D/)），并完全基于 **Grok 桌面端/CLI**、**OpenAI Codex 桌面端**、**Agent HUD** 及 **Antigravity** 的官方插件、Hooks、CLI 与 MCP 规范构建。
- **共创说明**：需求提出、使用场景设计与验收把关由 **BlueberryJuice（蓝莓汁）** 负责；插件与总机代码由 **DeepSeek Harness（大肥鱼）** 与 **Antigravity（哈基米）** 协作编写与测试完成。

---

## 许可协议

[MIT](LICENSE)
