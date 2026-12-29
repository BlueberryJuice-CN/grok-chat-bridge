'use strict';

/**
 * grok-chat-bridge 总机 daemon (v1.1)
 *  - 只监听 127.0.0.1；普通 API 需要 x-bridge-token（运行时文件 data/daemon.json）
 *  - Hook 端点路径内嵌随机 hookToken：/v1/hook/<hookToken>/<event>，仅本机 + application/json + 无 Origin
 *  - 消息状态机 queued -> claimed -> delivered，认领是同步原子操作；同一消息只允许一个认领者
 *  - 全部事件驱动：Hook / 唤醒子进程 / 长连接等待 / 一次性兜底定时器，没有消息轮询循环
 *  - awaiting_continuation 只由 Stop/StopFailure/StopCancelled/SessionEnd 或唤醒进程退出解除，不靠短墙钟硬清；
 *    长周期看门狗只核对活动证据（会话文件 mtime / Hook 时间 / 唤醒进程）：
 *    桌面会话走 --session-send 安全排队且不主动清 awaiting；仅 daemon 自己拉起的 CLI 唤醒（owner=wake、子进程已退）才可判定失效
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { loadConfig, ensureDirs, grokChildEnv, isFile } = require('../lib/config');
const { loadStore } = require('./store');
const sessions = require('./sessions');
const breaker = require('./breaker');
const codexHud = require('./codex-hud');

const VERSION = '1.1.0';
const STARTED = new Date().toISOString();
/** Grok 原生允许 8 次续写，但第 8 次 block 后 Grok 强制收尾且不再触发 Stop Hook。
 *  自己最多只 block 7 次：第 8 次 Stop 一定还会来，可以正常返回空对象收尾并清理 awaiting_continuation。 */
const MAX_STOP_BLOCKS_PER_TURN = 7;
const cfg = loadConfig();
ensureDirs(cfg);
const store = loadStore(cfg);
const { state, messages } = store;
const logFile = path.join(cfg.dataDir, 'daemon.log');

function log(...args) {
  const line = `[${new Date().toISOString()}] ${args.join(' ')}\n`;
  try { fs.appendFileSync(logFile, line); } catch (e) { /* ignore */ }
}

/* ------------------------------------------------------------------ */
/* 运行时状态（内存）                                                   */
/* ------------------------------------------------------------------ */

const timers = new Map();       // key -> Timeout
const waiters = new Map();      // msgId -> Set<waiter>
const activeWakes = new Map();  // msgId -> wake
const codexProbes = new Set();  // session_id (防同 target 并发重入)
let runtimeToken = '';
let lastScan = { sessions: [], byAgent: new Map() };
let shuttingDown = false;
let shutdownPromise = null;

const LOCK_PATH = path.join(cfg.dataDir, 'daemon.lock');
const HOOK_PREFIX = cfg.hookToken ? `/v1/hook/${cfg.hookToken}/` : '';
const HOOK_EVENTS = new Set(['session-start', 'user-prompt', 'stop', 'turn-end', 'session-end']);

function setTimer(key, fn, ms) {
  clearTimer(key);
  const t = setTimeout(() => {
    timers.delete(key);
    try { fn(); } catch (e) { log('timer error', key, e && e.stack || e); }
  }, Math.max(0, ms));
  if (t.unref) t.unref();
  timers.set(key, t);
}

function clearTimer(key) {
  const t = timers.get(key);
  if (t) {
    clearTimeout(t);
    timers.delete(key);
  }
}

/* ------------------------------------------------------------------ */
/* 基础工具                                                             */
/* ------------------------------------------------------------------ */

function nowIso() { return new Date().toISOString(); }

function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e && e.code === 'EPERM'; }
}

/** 容忍 stdout 前后夹杂日志的 JSON 解析：优先整体解析，失败则从后往前找能解析的对象。 */
function parseJsonLoose(text) {
  const t = String(text === undefined || text === null ? '' : text).trim();
  if (!t) return null;
  try { return JSON.parse(t); } catch (e) { /* continue */ }
  // 逐行找候选（末行 JSON）
  const lines = t.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try { return JSON.parse(lines[i]); } catch (e) { /* continue */ }
  }
  // 从后往前找 '{' 尝试解析到最后一个 '}'
  const last = t.lastIndexOf('}');
  if (last < 0) return null;
  let idx = t.lastIndexOf('{', last);
  while (idx >= 0) {
    try { return JSON.parse(t.slice(idx, last + 1)); } catch (e) { /* continue */ }
    if (idx === 0) break;
    idx = t.lastIndexOf('{', idx - 1);
  }
  return null;
}

function normClient(id, client) {
  const c = String(client || '').trim().toLowerCase();
  if (c === 'grok-desktop') return 'grok-desktop';
  if (c === 'grok' || c === 'grok-cli') {
    const d = lastScan.byAgent.get(id);
    return d ? 'grok-desktop' : 'grok-cli';
  }
  return c || 'other';
}

function isGrokClient(s) {
  return !!s && (s.client === 'grok' || s.client === 'grok-desktop' || s.client === 'grok-cli');
}

/** 是否 Grok 目标：以 desktop_session_id 为准（D7），不单看 client。 */
function isDesktopSession(s) {
  return !!(s && s.desktop_session_id);
}

function isGrokTarget(s) {
  return isGrokClient(s) || isDesktopSession(s);
}

function isCodexTarget(s) {
  return !!(s && s.client === 'codex');
}

function isHudTarget(s) {
  return !!(s && (s.client === 'codex' || s.client === 'antigravity'));
}

function aliasOf(s) {
  if (!s) return '';
  return (Array.isArray(s.aliases) && s.aliases[0]) || '';
}

function brief(s) {
  if (!s) return null;
  return {
    session_id: s.session_id,
    aliases: Array.isArray(s.aliases) ? s.aliases.slice() : [],
    client: s.client,
    status: s.status,
    title: String(s.title || '').slice(0, 120),
    cwd: s.cwd || '',
    stage: s.stage || null,
    last_active_at: s.last_active_at || null,
    desktop_session_id: s.desktop_session_id || null,
    hud_session_id: s.hud_session_id || null,
    archived: !!s.archived,
    busy: !!s.busy
  };
}

function msgPublic(m) {
  const fromS = store.findSession(m.from);
  const toS = store.findSession(m.to);
  return {
    id: m.id,
    from: m.from,
    from_alias: aliasOf(fromS) || null,
    to: m.to,
    to_alias: aliasOf(toS) || null,
    text: m.text,
    stage: m.stage || null,
    files: Array.isArray(m.files) ? m.files : [],
    require_reply: !!m.require_reply,
    reply_to: m.reply_to || null,
    status: m.status,
    created_at: m.created_at,
    claimed_at: m.claimed_at || null,
    claimed_by: m.claimed_by || null,
    delivered_at: m.delivered_at || null,
    delivered_via: m.delivered_via || null,
    read_at: m.read_at || null,
    queue_item_id: m.queue_item_id || null,
    queued_in_app_at: m.queued_in_app_at || null,
    paused_reason: m.paused_reason || null,
    attempts: m.attempts || 0,
    last_error: m.last_error || null,
    transitions: Array.isArray(m.transitions) ? m.transitions : []
  };
}

function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) return resolve({});
      try { resolve(JSON.parse(text)); } catch (e) { reject(new Error('invalid JSON body')); }
    });
    req.on('error', reject);
  });
}

function json(res, status, data) {
  if (res.writableEnded) return;
  const body = JSON.stringify(data);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), 'cache-control': 'no-store' });
  res.end(body);
}

function isLoopback(req) {
  const a = req.socket.remoteAddress || '';
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

/* ------------------------------------------------------------------ */
/* 会话注册 / 别名                                                       */
/* ------------------------------------------------------------------ */

function doImport(force) {
  const r = sessions.importDisk(store, { force: !!force });
  lastScan = r.scan;
  return r;
}

function ensureSession(id, fields = {}) {
  let s = state.sessions[id];
  const now = nowIso();
  const mapped = lastScan.byAgent.get(id);
  if (!s) {
    const desktopId = fields.desktop_session_id || (mapped ? mapped.desktop_id : null);
    let client = fields.client ? normClient(id, fields.client) : 'other';
    if (client === 'grok-cli' && desktopId) client = 'grok-desktop';
    s = sessions.newSessionRecord(id, {
      client,
      title: fields.title || '',
      cwd: fields.cwd || '',
      status: fields.status || 'active',
      stage: fields.stage || null,
      source: fields.source || 'manual',
      desktop_session_id: desktopId,
      archived: false,
      hud_session_id: fields.hud_session_id || null,
      last_active_at: now,
      created_at: now
    });
    state.sessions[id] = s;
  } else {
    if (fields.cwd) s.cwd = fields.cwd;
    if (fields.title) s.title = fields.title;
    if (fields.stage && !s.stage) s.stage = fields.stage;
    if (fields.client) s.client = normClient(id, fields.client);
    if (fields.desktop_session_id && !s.desktop_session_id) s.desktop_session_id = fields.desktop_session_id;
    if (!s.desktop_session_id && mapped && mapped.desktop_id) s.desktop_session_id = mapped.desktop_id;
    if (fields.hud_session_id) s.hud_session_id = fields.hud_session_id;
    if (fields.status) s.status = fields.status;
    s.last_active_at = now;
  }
  // D7：有 desktop_session_id 就保证 client 升级为 grok-desktop
  if (s.desktop_session_id && (s.client === 'grok-cli' || s.client === 'grok')) s.client = 'grok-desktop';
  s.busy = !!s.busy;
  s.wake_in_flight = !!s.wake_in_flight;
  s.awaiting_continuation = !!s.awaiting_continuation;
  s.turn = s.turn || null;
  return s;
}

function handleRegister(body) {
  doImport();
  const sid = String(body.session_id || '').trim();
  if (!sid || sid.length > 200) return { status: 400, body: { error: 'session_id 必填且需合法' } };
  const s = ensureSession(sid, {
    client: body.client || (body.grok ? 'grok' : undefined),
    cwd: body.cwd || '',
    title: body.title || '',
    status: body.status || 'active',
    stage: body.stage || null,
    desktop_session_id: body.desktop_session_id || undefined,
    hud_session_id: body.hud_session_id || undefined,
    source: body.source || 'register'
  });
  store.saveState();
  return { status: 200, body: { ok: true, session: brief(s) } };
}

function handleClaimAlias(body) {
  doImport();
  const sid = String(body.session_id || '').trim();
  if (!sid) return { status: 400, body: { error: 'session_id 必填' } };
  const alias = String(body.alias || '').trim();
  if (!alias) return { status: 400, body: { error: 'alias 必填' } };
  if (alias.length > 80) return { status: 400, body: { error: 'alias 过长（≤80）' } };
  if (/[\u0000-\u001f\u007f]/.test(alias)) return { status: 400, body: { error: 'alias 含非法字符' } };
  if (body.status !== undefined && body.status !== 'active' && body.status !== 'standby') {
    return { status: 400, body: { error: 'status 只能是 active 或 standby' } };
  }
  let s = store.findSession(sid);
  if (!s) {
    s = ensureSession(sid, {
      client: body.client || 'other',
      cwd: body.cwd || '',
      title: body.title || '',
      status: 'active',
      desktop_session_id: body.desktop_session_id || undefined,
      hud_session_id: body.hud_session_id || undefined,
      source: 'claim'
    });
  }
  const r = sessions.registerAlias(state, alias, s.session_id);
  if (!r.ok) {
    return { status: 409, body: { error: 'alias_taken', alias, owner_session_id: r.owner, owner_alias: r.owner_alias, message: `别名「${alias}」已属于会话 ${r.owner}，永久别名不可被覆盖` } };
  }
  if (body.stage !== undefined && body.stage !== null) s.stage = String(body.stage).slice(0, 80);
  if (body.hud_session_id) s.hud_session_id = String(body.hud_session_id).trim();
  if (body.status) {
    s.status = body.status;
    // 显式把归档会话设回 active：用户放行，后续扫描不再反复归档
    if (body.status === 'active') { s.archived = false; s.revived = true; }
  }
  s.last_active_at = nowIso();
  store.saveState();
  return { status: 200, body: { ok: true, alias: r.alias, session: brief(s) } };
}

function handleListSessions(query) {
  doImport();
  const all = query.all === 'true' || query.all === '1';
  const cwdFilter = String(query.cwd_filter || '').trim().toLowerCase();
  const visible = Object.values(state.sessions).filter((s) => !s.archived);
  let list = visible;
  if (!all) list = list.filter((s) => s.status === 'active');
  if (cwdFilter) list = list.filter((s) => String(s.cwd || '').toLowerCase().includes(cwdFilter));
  list.sort((a, b) => {
    const aa = a.status === 'active' ? 0 : 1;
    const bb = b.status === 'active' ? 0 : 1;
    if (aa !== bb) return aa - bb;
    return String(b.last_active_at || '').localeCompare(String(a.last_active_at || ''));
  });
  return {
    status: 200,
    body: {
      ok: true,
      total: visible.length,
      shown: list.length,
      active_count: visible.filter((s) => s.status === 'active').length,
      standby_count: visible.filter((s) => s.status === 'standby').length,
      sessions: list.map(brief)
    }
  };
}

/* ------------------------------------------------------------------ */
/* 目标解析 / 消息卡                                                     */
/* ------------------------------------------------------------------ */

function resolveTarget(toQuery, wakeStandby) {
  const q = String(toQuery || '').trim();
  if (!q) return { error: 'empty', message: 'to 不能为空' };
  const qKey = q.replace(/^【|】$/g, '').trim().toLowerCase();
  // 1) 精确 session_id / desktop_session_id
  let s = store.findSession(qKey);
  if (s && s.archived) return { error: 'archived', message: `目标「${q}」已归档，不参与唤醒` };
  if (s) return { session: s, match: 'id' };
  // 2) 精确永久别名
  const a = state.aliases[qKey];
  if (a) {
    s = state.sessions[a.session_id];
    if (s && s.archived) return { error: 'archived', message: `目标「${q}」已归档，不参与唤醒` };
    if (s) return { session: s, match: 'alias' };
  }
  // 3) 模糊匹配：标题/别名包含；standby 需要 wake_standby=true 才参与
  const lower = qKey;
  const cands = Object.values(state.sessions).filter((x) => {
    if (x.archived) return false;
    if (x.status === 'standby' && !wakeStandby) return false;
    if (String(x.title || '').toLowerCase().includes(lower)) return true;
    return (x.aliases || []).some((al) => al.toLowerCase().includes(lower));
  });
  if (cands.length === 1) return { session: cands[0], match: 'fuzzy' };
  if (cands.length > 1) {
    return {
      error: 'ambiguous',
      message: `目标「${q}」匹配到多个会话（默认不碰 standby，可精确到别名或传 wake_standby=true）`,
      candidates: cands.slice(0, 10).map((c) => ({ session_id: c.session_id, aliases: c.aliases, status: c.status, title: String(c.title || '').slice(0, 60) }))
    };
  }
  return {
    error: 'not_found',
    message: `找不到目标「${q}」。可用 active 别名见 bridge_list_sessions()，查老会话传 all=true。`,
    active: Object.values(state.sessions).filter((x) => x.status === 'active' && !x.archived).slice(0, 30).map((x) => ({ session_id: x.session_id, aliases: x.aliases }))
  };
}

function resolveFiles(files, sender) {
  if (!Array.isArray(files)) return [];
  const out = [];
  for (const f of files.slice(0, 20)) {
    if (typeof f !== 'string' || !f.trim()) continue;
    let p = f.trim();
    if (!path.isAbsolute(p)) p = path.resolve(sender.cwd || cfg.root, p);
    p = path.normalize(p);
    let exists = false;
    let size = null;
    try {
      const st = fs.statSync(p);
      exists = st.isFile();
      size = st.size;
    } catch (e) { /* missing */ }
    out.push({ path: p, exists, size });
  }
  return out;
}

function buildCard(msg) {
  const fromS = store.findSession(msg.from);
  const fromLabel = aliasOf(fromS) || msg.from;
  const lines = [];
  lines.push(`[grok-chat-bridge msg=${msg.id}] from=${fromLabel} from_id=${msg.from} stage=${msg.stage || '-'}${msg.require_reply ? ' require_reply=true' : ''}`);
  lines.push(String(msg.text || '').trim());
  if (Array.isArray(msg.files) && msg.files.length) {
    lines.push('本地黑板指针（只给路径，按需直接读取文件；不要复述历史上下文）：');
    for (const f of msg.files) lines.push(`- ${f.path}${f.exists ? '' : ' (missing)'}`);
  }
  lines.push(
    `— 回信：调用桥接 MCP 工具 bridge_send(to="${fromLabel}", text=..., stage="${msg.stage || ''}", require_reply=...)；` +
    `查看未读用 bridge_inbox()；若本消息标了 require_reply=true，处理完必须回复。同一 msg id 只需处理一次。`
  );
  return lines.join('\n');
}

/* ------------------------------------------------------------------ */
/* 投递 / 认领                                                          */
/* ------------------------------------------------------------------ */

function pushTransition(msg, status, extra) {
  msg.transitions = Array.isArray(msg.transitions) ? msg.transitions : [];
  msg.transitions.push(Object.assign({ status, at: nowIso() }, extra || {}));
  if (msg.transitions.length > 20) msg.transitions = msg.transitions.slice(-20);
}

function hasReplyTo(msgId) {
  return messages.some((m) => m.reply_to === msgId);
}

function claimMessage(msg, by, leaseMs) {
  if (!msg || msg.status !== 'queued') return null;
  const now = nowIso();
  const token = crypto.randomBytes(8).toString('hex');
  msg.status = 'claimed';
  msg.claimed_by = by;
  msg.claimed_at = now;
  msg.claim_token = token;
  msg.claim_expires_at = new Date(Date.now() + leaseMs).toISOString();
  msg.updated_at = now;
  pushTransition(msg, 'claimed', { by });
  store.saveMessages();
  return token;
}

function pairSummary(p) {
  return {
    pair_key: p.pair_key,
    auto_rounds: p.auto_rounds || 0,
    total_auto_rounds: p.total_auto_rounds !== undefined ? p.total_auto_rounds : (p.auto_rounds || 0),
    paused: !!p.paused,
    paused_by_limit: !!p.paused_by_limit,
    hard_paused: !!p.hard_paused,
    cooldown_until: p.cooldown_until || null,
    limit: cfg.breakerLimit,
    hard_limit: breaker.effectiveHardLimit(cfg)
  };
}

function scheduleBreakerCooldown(pair) {
  if (!pair || !pair.paused || pair.hard_paused || !pair.cooldown_until) return;
  const key = 'brcool:' + pair.pair_key;
  const delay = Math.max(20, Date.parse(pair.cooldown_until) - Date.now() + 20);
  setTimer(key, () => {
    const r = breaker.releaseSoftCooldown(store, pair.pair_key);
    if (!r.resumed) return;
    for (const m of messages) {
      if (m.status !== 'queued') continue;
      if (breaker.pairKey(m.from, m.to) !== pair.pair_key) continue;
      if (m.reply_to && waiters.has(m.reply_to)) {
        const token = claimMessage(m, 'mcp-wait-reply', cfg.claimLeaseMs);
        if (token) {
          const br = markDelivered(m, 'mcp-wait-reply', { token, read: true });
          if (br && br.paused) break;
        }
      }
    }
    store.saveState();
    store.saveMessages();
    log(`breaker cooldown expired pair=${pair.pair_key} released=${r.released} total_rounds=${r.pair.total_auto_rounds}`);
    pump();
  }, delay);
}

function pausePairMessages(a, b) {
  const soft = breaker.isSoftCooldown(state, a, b);
  let changed = false;
  for (const m of messages) {
    if (m.status !== 'queued') continue;
    if (breaker.pairKey(m.from, m.to) !== breaker.pairKey(a, b)) continue;
    m.status = 'paused_by_limit';
    m.paused_reason = soft ? 'breaker_cooldown' : 'breaker';
    m.updated_at = nowIso();
    pushTransition(m, 'paused_by_limit', { reason: m.paused_reason });
    changed = true;
    if (!soft) {
      notifyWaitersPaused(m);
      notifyWaitersReplyPaused(m);
    }
  }
  if (changed) store.saveMessages();
}

function markDelivered(msg, via, opts = {}) {
  if (!msg || (msg.status !== 'claimed' && msg.status !== 'queued_in_app')) return null;
  const now = nowIso();
  if (opts.token && msg.claim_token && msg.claim_token !== opts.token) return null;
  const wasQueuedInApp = msg.status === 'queued_in_app';
  msg.status = 'delivered';
  msg.delivered_at = now;
  msg.delivered_via = via;
  msg.claim_token = null;
  msg.claim_expires_at = null;
  msg.claim_pid = null;
  msg.claim_queue_item_id = msg.queue_item_id || null;
  msg.updated_at = now;
  if (opts.read !== false) msg.read_at = opts.readAt || now;
  pushTransition(msg, 'delivered', wasQueuedInApp ? { via, confirmed_by: 'user-prompt' } : { via });
  const target = store.findSession(msg.to);
  if (target) target.last_active_at = now;
  const br = breaker.noteAutoDelivery(store, msg.from, msg.to);
  store.saveMessages();
  store.saveState();
  log(`delivered ${msg.id} ${msg.from}->${msg.to} via=${via}${wasQueuedInApp ? ' (confirmed queued_in_app)' : ''} pair_rounds=${br.pair.auto_rounds} total=${br.pair.total_auto_rounds} paused=${br.paused} hard=${br.hard_paused}`);
  if (br.paused) {
    if (!opts.deferPause) pausePairMessages(msg.from, msg.to);
    if (!br.hard_paused && br.cooldown_until) scheduleBreakerCooldown(br.pair);
  }
  if (msg.reply_to && waiters.has(msg.reply_to)) resolveWaitersForReply(msg);
  return br;
}

/** 会话是否有已交给桌面 app 外部队列、但还没被 UserPromptSubmit 卡片回调确认的消息（高危 #2）。 */
function hasQueuedInApp(sessionId) {
  return messages.some((m) => m.to === sessionId && m.status === 'queued_in_app');
}

function appQueueLeaseMs() {
  if (cfg.appQueueLeaseMs > 0) return cfg.appQueueLeaseMs;
  return Math.max(cfg.wakeTimeoutMs, 300000);
}

/** 桌面 --session-send 返回 status="queued"：进入 queued_in_app（记录 queueItemId），不落 delivered、不计熔断。 */
function markQueuedInApp(msg, parsed, token) {
  if (!msg || msg.status !== 'claimed') return false;
  if (msg.claim_token !== token) return false;
  const now = nowIso();
  msg.status = 'queued_in_app';
  msg.queued_in_app_at = now;
  msg.queue_item_id = (parsed && parsed.queueItemId) || null;
  msg.claim_token = null;
  msg.claim_expires_at = new Date(Date.now() + appQueueLeaseMs()).toISOString();
  msg.updated_at = now;
  pushTransition(msg, 'queued_in_app', { queue_item_id: msg.queue_item_id, via: 'grok-session-send' });
  store.saveMessages();
  setTimer('appq:' + msg.id, () => pump(), appQueueLeaseMs() + 30);
  log(`queued_in_app ${msg.id} -> ${msg.to} item=${msg.queue_item_id || '-'} lease=${appQueueLeaseMs()}ms`);
  return true;
}

function requeueMessage(msg, reason, opts = {}) {
  if (!msg) return;
  const now = nowIso();
  if (opts.attempt !== false) msg.attempts = (msg.attempts || 0) + 1;
  msg.last_error = reason || null;
  msg.updated_at = now;
  msg.claimed_by = null;
  msg.claim_token = null;
  msg.claim_expires_at = null;
  msg.claim_pid = null;
  msg.queue_item_id = null;
  msg.queued_in_app_at = null;
  if ((msg.attempts || 0) >= cfg.maxDeliverAttempts) {
    msg.status = 'failed';
    pushTransition(msg, 'failed', { reason: reason || 'max_attempts' });
    notifyWaitersFailed(msg, reason);
    notifyWaitersReplyFailed(msg, reason);
  } else {
    msg.status = 'queued';
    pushTransition(msg, 'queued', { reason: reason || 'requeue' });
  }
  store.saveMessages();
  log(`requeue ${msg.id} attempts=${msg.attempts} reason=${reason}`);
}

function failMessage(msg, reason) {
  if (!msg) return;
  msg.status = 'failed';
  msg.last_error = reason || null;
  msg.updated_at = nowIso();
  msg.claim_token = null;
  msg.claim_expires_at = null;
  msg.claim_pid = null;
  msg.queue_item_id = null;
  msg.queued_in_app_at = null;
  pushTransition(msg, 'failed', { reason: reason || 'failed' });
  store.saveMessages();
  notifyWaitersFailed(msg, reason);
  notifyWaitersReplyFailed(msg, reason);
  log(`failed ${msg.id} reason=${reason}`);
}

function markPausedMessage(msg, reason) {
  const soft = breaker.isSoftCooldown(state, msg.from, msg.to);
  const actualReason = soft ? 'breaker_cooldown' : (reason || 'breaker');
  msg.status = 'paused_by_limit';
  msg.paused_reason = actualReason;
  msg.updated_at = nowIso();
  msg.claim_token = null;
  msg.claim_expires_at = null;
  msg.claim_pid = null;
  msg.queue_item_id = null;
  msg.queued_in_app_at = null;
  pushTransition(msg, 'paused_by_limit', { reason: actualReason });
  store.saveMessages();
  if (!soft) {
    notifyWaitersPaused(msg);
    notifyWaitersReplyPaused(msg);
  }
}

/** 从会话的 queued 消息里取最早一条（熔断中的 pair 跳过并标记暂停）。 */
function pickQueuedFor(sessionId) {
  for (const m of messages) {
    if (m.status !== 'queued') continue;
    if (m.to !== sessionId) continue;
    if (breaker.isPaused(state, m.from, m.to)) {
      markPausedMessage(m, 'breaker');
      continue;
    }
    return m;
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* 唤醒：Grok 桌面（官方 --session-send）/ Grok CLI（-p -r）              */
/* ------------------------------------------------------------------ */

function setBusy(session, promptId, owner) {
  // 不覆盖已有 busy_prompt_id；已 busy 时保留原 busy_since（用于 stale 计时）
  if (!session.busy) {
    session.busy = true;
    session.busy_since = nowIso();
  }
  if (promptId) session.busy_prompt_id = promptId;
  else if (session.busy_prompt_id === undefined) session.busy_prompt_id = null;
  if (owner) session.busy_owner = owner;
}

function clearBusy(session) {
  session.busy = false;
  session.busy_since = null;
  session.busy_prompt_id = null;
  session.busy_owner = null;
  session.awaiting_continuation = false;
  session.awaiting_owner = null;
  session.cooldown_until = 0;
  clearTimer('recheck:' + session.session_id);
  clearTimer('stale:' + session.session_id);
  clearTimer('awaiting:' + session.session_id);
}

function resolveWakeCommand(target, card) {
  const isDesktop = isDesktopSession(target);
  let exe;
  let args;
  if (isDesktop) {
    if (cfg.grokAppRunner.length) {
      exe = cfg.grokAppRunner[0];
      args = cfg.grokAppRunner.slice(1).concat(['--session-send', target.desktop_session_id, '--prompt', card]);
    } else {
      if (!cfg.grokAppBin || !isFile(cfg.grokAppBin)) {
        return { error: 'grokAppBin not found (配置 grokAppBin 或环境变量 BRIDGE_GROK_APP_BIN)' };
      }
      exe = cfg.grokAppBin;
      args = ['--session-send', target.desktop_session_id, '--prompt', card];
    }
  } else if (cfg.grokRunner.length) {
    exe = cfg.grokRunner[0];
    args = cfg.grokRunner.slice(1).concat(['-p', card, '-r', target.session_id, '--output-format', 'json'], cfg.grokWakeArgs || []);
  } else {
    if (!cfg.grokBin || !isFile(cfg.grokBin)) {
      return { error: 'grokBin not found (配置 grokBin 或环境变量 BRIDGE_GROK_BIN)' };
    }
    exe = cfg.grokBin;
    args = ['-p', card, '-r', target.session_id, '--output-format', 'json'].concat(cfg.grokWakeArgs || []);
  }
  return { exe, args, isDesktop };
}

function claimAndDeliver(msg, target, trigger, opts = {}) {
  if (!msg || msg.status !== 'queued') return false;
  if (!isGrokTarget(target)) return false;
  if (target.archived) { failMessage(msg, 'target_archived'); return false; }
  if (breaker.isPaused(state, msg.from, msg.to)) {
    markPausedMessage(msg, 'breaker');
    return false;
  }
  const card = buildCard(msg);
  const cmd = resolveWakeCommand(target, card);
  if (cmd.error) {
    requeueMessage(msg, cmd.error);
    return false;
  }
  const token = claimMessage(msg, trigger || 'daemon', cfg.wakeTimeoutMs + 10000);
  if (!token) return false;

  setBusy(target, null, 'wake');
  target.wake_in_flight = true;
  target.wake_token = token;
  if (!opts.keepAwaiting) target.awaiting_continuation = false;
  store.saveState();

  const childCwd = target.cwd && fs.existsSync(target.cwd) ? target.cwd : cfg.root;
  const env = grokChildEnv(cfg);
  let child;
  try {
    child = spawn(cmd.exe, cmd.args, {
      cwd: childCwd,
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
  } catch (e) {
    if (target.wake_token === token) { target.wake_in_flight = false; target.wake_token = null; }
    if (!target.busy_prompt_id && !target.awaiting_continuation) clearBusy(target);
    requeueMessage(msg, 'spawn failed: ' + e.message);
    store.saveState();
    return false;
  }

  const wake = {
    msgId: msg.id,
    msg,
    target,
    kind: cmd.isDesktop ? 'grok-session-send' : 'grok-cli',
    isDesktop: cmd.isDesktop,
    token,
    child,
    startedAt: Date.now(),
    done: false,
    killTimer: null,
    hardTimer: null,
    exitTimer: null
  };
  activeWakes.set(msg.id, wake);
  msg.claim_pid = child.pid || null;
  store.saveMessages();
  log(`wake ${msg.id} -> ${target.session_id} (${cmd.isDesktop ? 'session-send ' + target.desktop_session_id : 'grok -p -r'}) pid=${child.pid || '-'}`);

  let stdout = '';
  let stderr = '';
  if (child.stdout) child.stdout.on('data', (d) => { if (stdout.length < 131072) stdout += d.toString('utf8'); });
  if (child.stderr) child.stderr.on('data', (d) => { if (stderr.length < 32768) stderr += d.toString('utf8'); });

  const wakeTimeout = cmd.isDesktop ? Math.min(cfg.wakeTimeoutMs, 60000) : cfg.wakeTimeoutMs;
  wake.killTimer = setTimeout(() => {
    if (wake.done) return;
    try { child.kill(); } catch (e) { /* ignore */ }
    // 等 exit 事件/close 事件；若进程或孙进程拖着不让收尾，再加一道硬超时强制 finish
    wake.hardTimer = setTimeout(() => {
      if (wake.done) return;
      finishWake(wake, { code: -1, error: `wake hard timeout after ${wakeTimeout}ms`, stdout, stderr, timedOut: true });
    }, 5000);
    if (wake.hardTimer.unref) wake.hardTimer.unref();
  }, wakeTimeout);
  if (wake.killTimer.unref) wake.killTimer.unref();

  const settleFrom = (code, signal) => {
    // 只依赖 exit 事件收尾：孙进程可能长期占着 stdout/stderr 管道，不能无限等 close。
    // exit 后再留 400ms 让 stdout 里已到达的 JSON 尽量收齐。
    if (wake.done || wake.exitTimer) return;
    wake.exitTimer = setTimeout(() => {
      finishWake(wake, { code, signal, stdout, stderr });
    }, 400);
    if (wake.exitTimer.unref) wake.exitTimer.unref();
  };
  child.on('error', (e) => {
    finishWake(wake, { code: -1, error: e.message, stdout, stderr });
  });
  child.on('exit', (code, signal) => settleFrom(code, signal));
  child.on('close', (code, signal) => {
    // close 通常紧跟 exit；同样做幂等保护
    settleFrom(code, signal);
  });
  return true;
}

function finishWake(wake, res) {
  if (!wake || wake.done) return;
  wake.done = true;
  clearTimeout(wake.killTimer);
  clearTimeout(wake.hardTimer);
  clearTimeout(wake.exitTimer);
  const { msg, target, isDesktop, token } = wake;
  if (activeWakes.get(msg.id) === wake) activeWakes.delete(msg.id);
  if (target.wake_token === token) {
    target.wake_in_flight = false;
    target.wake_token = null;
  }
  const cur = msg.status;
  const stillMine = cur === 'claimed' && msg.claim_token === token;
  let ok = false;
  let errText = '';
  let desktopQueued = false;
  let parsedOut = null;
  if (res.error) {
    errText = res.error;
  } else if (isDesktop) {
    parsedOut = parseJsonLoose(res.stdout);
    ok = res.code === 0 && !!parsedOut && parsedOut.ok === true;
    desktopQueued = ok && parsedOut.status === 'queued'; // 忙态：已交给 grok app 外部队列，尚未执行
    if (!ok) errText = `session-send code=${res.code} out=${(res.stdout || '').slice(0, 300)} err=${(res.stderr || '').slice(0, 300)}`;
  } else {
    parsedOut = parseJsonLoose(res.stdout);
    const sidOut = parsedOut && (parsedOut.sessionId || parsedOut.session_id);
    // D6：严格要求 sessionId 精确匹配目标会话，绝不凭 is_error=false 就算成功
    ok = res.code === 0 && !!parsedOut && sidOut === target.session_id;
    if (!ok) errText = `grok -p code=${res.code} sessionId=${sidOut || '-'} expect=${target.session_id} err=${(res.stderr || '').slice(-300)} out=${(res.stdout || '').slice(0, 200)}`;
  }

  if (ok) {
    if (stillMine) {
      if (desktopQueued) {
        // 高危 #2：status="queued" 不落 delivered，进 queued_in_app 等 UserPromptSubmit 卡片回调确认
        markQueuedInApp(msg, parsedOut, token);
      } else {
        markDelivered(msg, isDesktop ? 'grok-session-send' : 'grok-cli', { token });
      }
    }
    if (msg.claim_pid) msg.claim_pid = null;
    if (isDesktop) {
      // 若桌面端 hook 未及时上报 busy 变化：稍后一次性重查（只在 无 promptId、非续写等待、非唤醒中、无 queued_in_app 时清 busy）
      setTimer('recheck:' + target.session_id, () => {
        const s = store.findSession(target.session_id);
        if (s && s.busy && !s.busy_prompt_id && !s.awaiting_continuation && !s.wake_in_flight && !hasQueuedInApp(s.session_id)) {
          clearBusy(s);
          store.saveState();
          pump();
        }
      }, 30000);
    } else {
      clearBusy(target);
      setTimer('cooldown:' + target.session_id, () => pump(), 300);
    }
  } else {
    if (!target.awaiting_continuation && !target.busy_prompt_id) clearBusy(target);
    if (msg.claim_pid) msg.claim_pid = null;
    // 关机中：把回收留给 shutdown()，不改 attempts
    if (stillMine && !shuttingDown) requeueMessage(msg, errText || 'wake failed');
  }
  store.saveState();
  if (!shuttingDown) setTimer('pumpafter:' + target.session_id, () => pump(), 350);
}

/* ------------------------------------------------------------------ */
/* 事件泵：只处理当前可投递的消息，不循环轮询                              */
/* ------------------------------------------------------------------ */

function staleBusyMs() {
  if (cfg.staleBusyMs > 0) return cfg.staleBusyMs;
  return Math.max(120000, cfg.wakeTimeoutMs);
}

function staleRecheckMs() {
  if (cfg.staleRecheckMs > 0) return cfg.staleRecheckMs;
  return Math.max(1000, Math.min(staleBusyMs(), 60000));
}

function armStaleRecheck(session, overrideMs) {
  if (!session) return;
  const key = 'stale:' + session.session_id;
  if (overrideMs !== undefined) {
    // 延迟重查（高危 #1：CLI busy 仍在/有活动证据时，隔一段时间再核对）
    setTimer(key, () => pump(), overrideMs);
    return;
  }
  if (!session.busy_since) return;
  if (timers.has(key)) return;
  const due = Date.parse(session.busy_since) + staleBusyMs() + 50;
  setTimer(key, () => pump(), Math.max(200, due - Date.now()));
}

/* awaiting_continuation 的长周期看门狗（N1）：
 * 不会凭墙钟直接清 awaiting；到期先核对活动证据（Hook 活动时间 + 会话目录文件 mtime + wake 子进程）。
 * 只有整整一个看门狗窗口都没有任何活动迹象时才处理：
 *   - 桌面会话：用官方 --session-send 安全排队（忙时只是 queued，回合结束才执行）投递下一条，awaiting 留给 Hook 清；
 *   - CLI 会话：无活跃唤醒子进程且会话目录静默 → 判定该 turn 已失效，清 awaiting 并 pump。
 */
function awaitingWatchdogMs() {
  if (cfg.awaitingWatchdogMs > 0) return cfg.awaitingWatchdogMs;
  return Math.max(2 * staleBusyMs(), 600000);
}

function armAwaitingWatchdog(session) {
  if (!session || !session.awaiting_continuation) return;
  const key = 'awaiting:' + session.session_id;
  if (timers.has(key)) return;
  setTimer(key, () => onAwaitingWatchdog(session.session_id), awaitingWatchdogMs());
}

function onAwaitingWatchdog(sid) {
  const s = store.findSession(sid);
  if (!s || !s.awaiting_continuation) return;
  if (shuttingDown) return;
  const wd = awaitingWatchdogMs();
  const now = Date.now();
  if (s.wake_in_flight) { armAwaitingWatchdog(s); return; }
  const mtime = sessions.sessionActivityMtime(cfg, sid);
  const lastHook = s.last_hook_at ? Date.parse(s.last_hook_at) : (s.last_active_at ? Date.parse(s.last_active_at) : 0);
  const fresh = (mtime > 0 && now - mtime < wd) || (lastHook > 0 && now - lastHook < wd);
  if (fresh) { armAwaitingWatchdog(s); return; }
  if (isDesktopSession(s)) {
    const msg = pickQueuedFor(sid);
    if (msg && !s.wake_in_flight) {
      log(`awaiting watchdog: safe queue via session-send sid=${sid} msg=${msg.id}`);
      claimAndDeliver(msg, s, 'watchdog', { keepAwaiting: true });
    }
    armAwaitingWatchdog(s);
  } else if (s.awaiting_owner !== 'wake') {
    // 交互式 CLI 会话（不是 daemon 拉起的唤醒子进程）：静默一个窗口不能证明 turn 已死
    // （可能在等工具授权/长构建），绝不因此并开第二个 grok -p -r 操作同一 session_id；继续等 Hook 事件或用户插话。
    log(`awaiting watchdog: sid=${sid} owner=${s.awaiting_owner || 'hook'} not daemon-owned; keep waiting for hook events`);
    armAwaitingWatchdog(s);
  } else {
    log(`awaiting watchdog: daemon-owned CLI wake, no activity for >=${wd}ms sid=${sid}, treat turn as dead`);
    clearBusy(s);
    store.saveState();
    pump();
  }
}

function scheduleClaimRecovery(m) {
  if (m.status !== 'claimed' && m.status !== 'queued_in_app') return;
  const key = 'claimrec:' + m.id;
  const due = m.claim_expires_at ? Date.parse(m.claim_expires_at) : Date.now();
  setTimer(key, () => pump(), Math.max(50, due - Date.now() + 20));
}

function pump() {
  if (shuttingDown) return;
  const now = Date.now();
  const staleMs = staleBusyMs();

  let changed = false;
  // 认领租约过期回收（活跃唤醒有硬上限，超时强制收尾，防止孙进程占住管道导致永久卡死）
  for (const m of messages) {
    if (m.status === 'queued_in_app') {
      // 已交给桌面 app 外部队列、等 UserPromptSubmit 确认；租约到期仍未确认 → 按租约重投
      const due = m.claim_expires_at ? Date.parse(m.claim_expires_at) : 0;
      if (due && due <= now) {
        log(`queued_in_app lease expired ${m.id} -> requeue`);
        requeueMessage(m, 'app_queue_timeout');
        changed = true;
      } else if (due) {
        const key = 'appq:' + m.id;
        if (!timers.has(key)) setTimer(key, () => pump(), Math.max(50, due - now + 20));
      }
      continue;
    }
    if (m.status === 'claimed' && m.claim_expires_at && Date.parse(m.claim_expires_at) <= now) {
      const wake = activeWakes.get(m.id);
      if (wake) {
        if (now - wake.startedAt > cfg.wakeTimeoutMs + 60000) {
          log(`aborting stale wake ${m.id} age=${now - wake.startedAt}ms`);
          try { if (wake.child) wake.child.kill(); } catch (e) { /* ignore */ }
          finishWake(wake, { code: -1, error: 'stale wake force-aborted', stdout: '', stderr: '' });
          if (m.status === 'claimed') requeueMessage(m, 'stale_wake_aborted');
          changed = true;
        }
        continue;
      }
      requeueMessage(m, 'claim_expired');
      changed = true;
    }
  }

  for (const m of messages) {
    if (m.status !== 'queued') continue;
    const target = store.findSession(m.to);
    if (!target) {
      failMessage(m, 'target_missing');
      changed = true;
      continue;
    }
    if (target.archived) {
      failMessage(m, 'target_archived');
      changed = true;
      continue;
    }
    if (breaker.isPaused(state, m.from, m.to)) {
      markPausedMessage(m, 'breaker');
      changed = true;
      continue;
    }
    if (isCodexTarget(target)) {
      if (target.wake_in_flight || codexProbes.has(target.session_id)) continue;
      if (target.cooldown_until && target.cooldown_until > now) {
        setTimer('cooldown:' + target.session_id, () => pump(), target.cooldown_until - now + 20);
        continue;
      }
      if (target._nextHudProbeAt && target._nextHudProbeAt > now) {
        setTimer('codex:' + target.session_id, () => pump(), target._nextHudProbeAt - now + 20);
        continue;
      }
      const hasHud = !!codexHud.resolveHudCommand(cfg);
      const hasCodex = !!codexHud.resolveCodexCommand(cfg, 'x', 'x');
      if (hasHud && hasCodex) {
        deliverToCodex(m, target);
      } else {
        const missing = [!hasHud && 'agentHudBin', !hasCodex && 'codexBin'].filter(Boolean).join(',');
        if (!target._lastMissingBinLogAt || now - target._lastMissingBinLogAt >= 60000) {
          target._lastMissingBinLogAt = now;
          log(`codex auto-deliver skipped ${m.id} -> ${target.session_id}: missing ${missing} (codexBin=${cfg.codexBin || '-'} agentHudBin=${cfg.agentHudBin || '-'})`);
        }
        target._nextHudProbeAt = now + cfg.codexIdleRetryMs;
        setTimer('codex:' + target.session_id, () => pump(), cfg.codexIdleRetryMs);
      }
      continue;
    }
    if (!isGrokTarget(target)) continue; // Antigravity / 其它 MCP 客户端：等对方通过 bridge_inbox / bridge_wait_reply 取走（绝不刷 HUD 匿名 send_message）
    if (hasQueuedInApp(target.session_id)) continue; // 前面还有消息在 app 外部队列里等确认：保持 FIFO，暂停后续投递
    if (target.wake_in_flight) continue;
    if (target.awaiting_continuation) {
      // 只由 Stop/StopFailure/StopCancelled/SessionEnd/唤醒退出 解除；长周期看门狗只核对活动证据，不凭墙钟清
      armAwaitingWatchdog(target);
      continue;
    }
    if (target.busy) {
      const expired = target.busy_since && now - Date.parse(target.busy_since) > staleMs;
      if (!expired) {
        // 忙：桌面会话超时未被 Stop Hook 认领则 session-send 兜底；CLI 只等事件
        armBusyFallback(m, target);
        armStaleRecheck(target);
        continue;
      }
      if (isDesktopSession(target)) {
        log(`stale busy cleared (desktop) ${target.session_id}`);
        clearBusy(target);
        store.saveState();
      } else {
        // 高危 #1：CLI 复用活动证据（会话目录 mtime / last_hook_at / 唤醒归属），绝不凭墙钟强清 busy 并另开 grok -p -r。
        // 只有 daemon 自己拉起的唤醒（busy_owner=wake、子进程已退）且整窗无任何活动时，才判定该 turn 已死。
        const mtime = sessions.sessionActivityMtime(cfg, target.session_id);
        const lastHook = target.last_hook_at ? Date.parse(target.last_hook_at) : (target.busy_since ? Date.parse(target.busy_since) : 0);
        const fresh = (mtime > 0 && now - mtime < staleMs) || (lastHook > 0 && now - lastHook < staleMs);
        const daemonOwnedDeadWake = target.busy_owner === 'wake' && !target.wake_in_flight;
        if (!daemonOwnedDeadWake || fresh || target.wake_in_flight) {
          log(`stale busy deferred (cli) sid=${target.session_id} owner=${target.busy_owner || 'hook'} fresh=${fresh} wake=${!!target.wake_in_flight}`);
          armStaleRecheck(target, staleRecheckMs());
          armBusyFallback(m, target);
          continue;
        }
        log(`stale busy cleared (daemon-owned cli wake, no activity) ${target.session_id}`);
        clearBusy(target);
        store.saveState();
      }
    }
    if (target.cooldown_until && target.cooldown_until > now) {
      setTimer('cooldown:' + target.session_id, () => pump(), target.cooldown_until - now + 20);
      continue;
    }
    claimAndDeliver(m, target, 'daemon');
    if (m.status === 'claimed' || m.status === 'delivered' || m.status === 'failed') changed = true;
  }
  if (changed) store.saveState();
}

async function deliverToCodex(msg, target) {
  if (!codexHud.resolveHudCommand(cfg) || !codexHud.resolveCodexCommand(cfg, 'x', 'x')) return false;
  if (codexProbes.has(target.session_id)) return false;
  if (target.wake_in_flight) return false;
  codexProbes.add(target.session_id);
  let token = null;
  let shouldRepump = false;
  try {
    const hudRes = await codexHud.listHudSessions(cfg, 10000);
    if (shuttingDown) return false;
    const matched = codexHud.matchOpenCodexSession(target, (hudRes && hudRes.sessions) || []);
    if (!matched.ok) {
      log(`codex auto-deliver skipped ${msg.id} -> ${target.session_id}: ${matched.reason}`);
      target._nextHudProbeAt = Date.now() + cfg.codexIdleRetryMs;
      setTimer('codex:' + target.session_id, () => pump(), cfg.codexIdleRetryMs);
      return false;
    }
    const hs = matched.session;
    if (hs.state !== 'idle') {
      log(`codex target busy (${hs.state}) ${msg.id} -> ${target.session_id} hud=${hs.id}`);
      target._nextHudProbeAt = Date.now() + cfg.codexPollMs;
      setTimer('codex:' + target.session_id, () => pump(), cfg.codexPollMs);
      return false;
    }
    // 二次检查状态（防等待 list_sessions 期间消息被取走/归档/熔断）
    if (msg.status !== 'queued' || target.archived || breaker.isPaused(state, msg.from, msg.to)) {
      return false;
    }
    token = claimMessage(msg, 'codex-queue', 35000);
    if (!token) return false;
    target.wake_in_flight = true;
    target.wake_token = token;
    store.saveState();
    const card = buildCard(msg);
    const res = await codexHud.queueCodexMessage(cfg, hs.id, card, target.cwd, 30000);
    if (res && res.ok === true) {
      target.hud_session_id = hs.id;
      markDelivered(msg, 'codex-queue', { token, read: true });
      target.cooldown_until = Date.now() + 2500;
      target._nextHudProbeAt = 0;
      store.saveState();
      shouldRepump = true;
      log(`codex queued ${msg.id} -> ${target.session_id} thread=${hs.id} by=${matched.matched_by}`);
      return true;
    }
    requeueMessage(msg, (res && res.error) || 'codex_queue_failed');
    target._nextHudProbeAt = Date.now() + cfg.codexPollMs;
    setTimer('codex:' + target.session_id, () => pump(), cfg.codexPollMs);
    return false;
  } catch (e) {
    const errMsg = e && e.message ? e.message : String(e);
    if (token && msg.status === 'claimed' && msg.claim_token === token) {
      requeueMessage(msg, 'codex_error: ' + errMsg);
    } else {
      log(`codex probe error ${msg.id} -> ${target.session_id}: ${errMsg}`);
    }
    target._nextHudProbeAt = Date.now() + cfg.codexIdleRetryMs;
    setTimer('codex:' + target.session_id, () => pump(), cfg.codexIdleRetryMs);
    return false;
  } finally {
    codexProbes.delete(target.session_id);
    if (token && target.wake_token === token) {
      target.wake_in_flight = false;
      target.wake_token = null;
      store.saveState();
    }
    if (!shuttingDown && shouldRepump) {
      setTimer('pumpaftercodex:' + target.session_id, () => pump(), 150);
    }
  }
}

function armBusyFallback(msg, target) {
  // 只有桌面会话有“忙态被占用时经官方 --session-send 排队/插入”的兜底；CLI 忙态不并开第二个进程
  if (!isDesktopSession(target)) return;
  const key = 'fallback:' + msg.id;
  if (timers.has(key)) return;
  setTimer(key, () => {
    const m = store.findMessage(msg.id);
    if (!m || m.status !== 'queued') return;
    const t = store.findSession(m.to);
    if (!t || t.wake_in_flight) return;
    if (t.awaiting_continuation) return; // 续写进行中：绝不插入第二个提示
    if (hasQueuedInApp(t.session_id)) return; // 已有消息在 app 队列等确认：保持 FIFO
    if (t.archived) return;
    if (breaker.isPaused(state, m.from, m.to)) { pump(); return; }
    if (!t.busy) { pump(); return; } // 状态变了，重走 pump 统一判断
    if (!isDesktopSession(t)) { pump(); return; }
    log(`busy fallback ${m.id} -> session-send`);
    claimAndDeliver(m, t, 'fallback');
  }, cfg.busyFallbackMs);
}

/* ------------------------------------------------------------------ */
/* 长连接等待 bridge_wait_reply                                         */
/* ------------------------------------------------------------------ */

function addWaiter(msgId, waiter) {
  if (!waiters.has(msgId)) waiters.set(msgId, new Set());
  waiters.get(msgId).add(waiter);
}

function removeWaiter(msgId, waiter) {
  const set = waiters.get(msgId);
  if (!set) return;
  set.delete(waiter);
  if (!set.size) waiters.delete(msgId);
}

function finishWaiter(w, payload) {
  if (w.done) return;
  w.done = true;
  clearTimeout(w.timer);
  removeWaiter(w.msgId, w);
  try { json(w.res, 200, payload); } catch (e) { /* ignore */ }
}

function resolveWaitersForReply(replyMsg) {
  if (!replyMsg || !replyMsg.reply_to) return;
  const set = waiters.get(replyMsg.reply_to);
  if (!set) return;
  for (const w of Array.from(set)) {
    finishWaiter(w, {
      ok: true,
      replied: true,
      timed_out: false,
      reply: msgPublic(replyMsg),
      msg_id: replyMsg.reply_to
    });
  }
}

function notifyWaitersPaused(msg) {
  const set = waiters.get(msg.id);
  if (!set) return;
  for (const w of Array.from(set)) {
    finishWaiter(w, { ok: true, replied: false, timed_out: false, paused_by_limit: true, delivery_status: 'paused_by_limit', msg_id: msg.id, message: msgPublic(msg) });
  }
}

/** 回复消息本身被熔断暂停/失败时，通知正在等这条回复的 waiter（按原消息 id）。 */
function notifyWaitersReplyPaused(replyMsg) {
  if (!replyMsg || !replyMsg.reply_to) return;
  const set = waiters.get(replyMsg.reply_to);
  if (!set) return;
  for (const w of Array.from(set)) {
    finishWaiter(w, {
      ok: true,
      replied: false,
      timed_out: false,
      paused_by_limit: true,
      delivery_status: 'paused_by_limit',
      msg_id: replyMsg.reply_to,
      reply: msgPublic(replyMsg)
    });
  }
}

function notifyWaitersReplyFailed(replyMsg, reason) {
  if (!replyMsg || !replyMsg.reply_to) return;
  const set = waiters.get(replyMsg.reply_to);
  if (!set) return;
  for (const w of Array.from(set)) {
    finishWaiter(w, {
      ok: true,
      replied: false,
      timed_out: false,
      paused_by_limit: false,
      delivery_status: 'failed',
      msg_id: replyMsg.reply_to,
      error: reason || replyMsg.last_error || 'reply_failed',
      reply: msgPublic(replyMsg)
    });
  }
}

function notifyWaitersFailed(msg, reason) {
  const set = waiters.get(msg.id);
  if (!set) return;
  for (const w of Array.from(set)) {
    finishWaiter(w, { ok: true, replied: false, timed_out: false, delivery_status: 'failed', msg_id: msg.id, error: reason || msg.last_error || 'delivery_failed', message: msgPublic(msg) });
  }
}

function waitReplyPayloadForExisting(reply, msgId) {
  if (!reply) return null;
  if (reply.status === 'delivered') {
    return { ok: true, replied: true, timed_out: false, reply: msgPublic(reply), msg_id: msgId };
  }
  if (reply.status === 'paused_by_limit') {
    if (breaker.isSoftCooldown(state, reply.from, reply.to)) return null;
    return { ok: true, replied: false, timed_out: false, paused_by_limit: true, delivery_status: 'paused_by_limit', reply: msgPublic(reply), msg_id: msgId };
  }
  if (reply.status === 'failed') {
    // #8：已失败的回复立即返回，不等满超时
    return { ok: true, replied: false, timed_out: false, paused_by_limit: false, delivery_status: 'failed', error: reply.last_error || 'reply_failed', reply: msgPublic(reply), msg_id: msgId };
  }
  // queued / claimed / queued_in_app：回复还在投递中，继续等
  return null;
}

function handleWaitReply(body, req, res) {
  const msgId = String(body.msg_id || '').trim();
  const msg = store.findMessage(msgId);
  if (!msg) return json(res, 404, { error: 'msg_id not found', msg_id: msgId });
  const findReply = () => messages
    .filter((m) => m.reply_to === msg.id)
    .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))[0];
  const existingReply = findReply();
  const existingPayload = waitReplyPayloadForExisting(existingReply, msg.id);
  if (existingPayload) {
    return json(res, 200, existingPayload);
  }
  if (msg.status === 'failed') {
    return json(res, 200, { ok: true, replied: false, timed_out: false, delivery_status: 'failed', msg_id: msg.id, error: msg.last_error || 'delivery_failed' });
  }
  if ((msg.status === 'paused_by_limit' || breaker.isPaused(state, msg.from, msg.to)) && !breaker.isSoftCooldown(state, msg.from, msg.to)) {
    return json(res, 200, { ok: true, replied: false, timed_out: false, delivery_status: 'paused_by_limit', paused_by_limit: true, msg_id: msg.id, message: msgPublic(msg) });
  }
  const timeoutS = Math.min(cfg.maxWaitTimeoutS, Math.max(1, Number(body.timeout_s) || cfg.defaultWaitTimeoutS));
  const waiter = { res, msgId: msg.id, done: false, timer: null };
  waiter.timer = setTimeout(() => {
    const cur = store.findMessage(msgId);
    const reply = findReply();
    const rp = waitReplyPayloadForExisting(reply, msgId);
    if (rp) return finishWaiter(waiter, rp);
    if (reply && reply.status === 'failed') {
      return finishWaiter(waiter, { ok: true, replied: false, timed_out: false, delivery_status: 'failed', msg_id: msgId, error: reply.last_error || 'reply_failed', reply: msgPublic(reply) });
    }
    finishWaiter(waiter, {
      ok: true,
      replied: false,
      timed_out: true,
      msg_id: msgId,
      delivery_status: cur ? cur.status : 'unknown',
      delivery: cur ? { delivered_at: cur.delivered_at || null, delivered_via: cur.delivered_via || null, attempts: cur.attempts || 0, last_error: cur.last_error || null } : null
    });
  }, timeoutS * 1000);
  addWaiter(msg.id, waiter);
  res.on('close', () => {
    if (!waiter.done) {
      waiter.done = true;
      clearTimeout(waiter.timer);
      removeWaiter(msg.id, waiter);
    }
  });
}

/* ------------------------------------------------------------------ */
/* 业务处理：发消息 / 收件箱 / 放行 / hooks                              */
/* ------------------------------------------------------------------ */

function purgeOldIdempotency() {
  const idem = state.idempotency || {};
  const cutoff = Date.now() - 24 * 3600 * 1000;
  for (const [k, v] of Object.entries(idem)) {
    if (!v || !v.at || Date.parse(v.at) < cutoff) delete idem[k];
  }
}

function handleSend(body) {
  doImport();
  const fromId = String(body.from || body.session_id || '').trim();
  if (!fromId) return { status: 400, body: { error: 'from 必填（当前会话 id）' } };
  const rawIdemKey = body.idempotency_key ? String(body.idempotency_key).slice(0, 200) : null;
  // 幂等键按发送方隔离（N3）：同一 key 不同 sender 互不影响
  const idemKey = rawIdemKey ? `${fromId}:${rawIdemKey}` : null;
  if (idemKey && state.idempotency && state.idempotency[idemKey]) {
    const rec = state.idempotency[idemKey];
    if (rec.from && rec.from !== fromId) {
      return { status: 409, body: { error: 'idempotency_conflict', message: '幂等键属于其他发送方' } };
    }
    const em = store.findMessage(rec.msg_id);
    if (em) {
      const t = store.findSession(em.to);
      const p = breaker.getPair(state, em.from, em.to);
      return {
        status: 200,
        body: {
          ok: true,
          duplicate: true,
          message: msgPublic(em),
          message_id: em.id,
          to: brief(t),
          paused_by_limit: em.status === 'paused_by_limit',
          pair: pairSummary(p),
          note: '幂等键命中：未重复入队。'
        }
      };
    }
    // 记录在但消息不存在（异常残留）：清掉继续正常发送
    delete state.idempotency[idemKey];
  }

  let sender = store.findSession(fromId);
  if (!sender) {
    sender = ensureSession(fromId, {
      client: body.from_client || body.client || 'other',
      cwd: body.cwd || '',
      status: 'active',
      source: 'send'
    });
  } else if (body.cwd) {
    // #5：调用方（MCP bridge_send）显式带 cwd，早于 register 完成时也能正确解析相对 files
    sender.cwd = String(body.cwd);
  }

  const text = String(body.text === undefined || body.text === null ? '' : body.text).trim();
  if (!text) return { status: 400, body: { error: 'text 必填，只传增量短消息' } };
  if (text.length > 16000) return { status: 400, body: { error: 'text 过长（≤16000 字符），大段内容请落本地文件后传 files 指针' } };
  const to = String(body.to || '').trim();
  if (!to) return { status: 400, body: { error: 'to 必填（别名或 session_id）' } };

  const wakeStandby = !!body.wake_standby;
  let resolved = resolveTarget(to, wakeStandby);
  // 扫描有短 TTL 节流：找不到目标时强制补扫一次再判断（新会话立即可寻）
  if (resolved.error === 'not_found' || resolved.error === 'ambiguous') {
    doImport(true);
    resolved = resolveTarget(to, wakeStandby);
  }
  if (resolved.error) return { status: resolved.error === 'not_found' || resolved.error === 'archived' ? 404 : 400, body: resolved };
  const target = resolved.session;
  if (target.session_id === sender.session_id) {
    return { status: 400, body: { error: '不能给自己发消息' } };
  }

  let wokeStandby = false;
  if (target.status === 'standby') {
    // 能走到这里说明是精确别名/ID，或显式 wake_standby=true 的模糊命中
    target.status = 'active';
    wokeStandby = true;
  }

  const stage = body.stage !== undefined && body.stage !== null ? String(body.stage).slice(0, 80) : null;
  const files = resolveFiles(body.files, sender);
  const requireReply = !!body.require_reply;

  const pair = breaker.getPair(state, sender.session_id, target.session_id);
  const now = nowIso();
  const msg = {
    id: `m_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
    from: sender.session_id,
    to: target.session_id,
    text,
    stage: stage || null,
    files,
    require_reply: requireReply,
    wake_standby: wakeStandby,
    auto: true,
    status: 'queued',
    reply_to: null,
    created_at: now,
    updated_at: now,
    claimed_at: null,
    claimed_by: null,
    claim_token: null,
    claim_expires_at: null,
    claim_pid: null,
    delivered_at: null,
    delivered_via: null,
    read_at: null,
    paused_reason: null,
    attempts: 0,
    last_error: null,
    transitions: [{ status: 'queued', at: now, by: 'send' }]
  };
  if (idemKey) msg.idempotency_key = idemKey;

  // #3：显式 reply_to 优先（bridge_send 可选参数），校验必须指向「收件方发给发送方」的一条消息
  const explicitReplyTo = body.reply_to !== undefined && body.reply_to !== null ? String(body.reply_to).trim() : '';
  if (explicitReplyTo) {
    const orig = store.findMessage(explicitReplyTo);
    if (!orig) {
      return { status: 400, body: { error: 'invalid_reply_to', message: `reply_to 指向的消息不存在: ${explicitReplyTo}` } };
    }
    if (orig.from !== target.session_id || orig.to !== sender.session_id) {
      return { status: 400, body: { error: 'invalid_reply_to', message: 'reply_to 必须指向收件方发给发送方的一条消息' } };
    }
    msg.reply_to = explicitReplyTo;
  } else {
    // 自动串联回执（回退启发式）：优先匹配带 waiter 在等 / require_reply 的最近一条未回消息（D8）
    const pendingInbound = messages
      .filter((m) => m.from === target.session_id && m.to === sender.session_id && m.status === 'delivered' && !hasReplyTo(m.id));
    if (pendingInbound.length) {
      const score = (m) => (waiters.has(m.id) ? 4 : 0) + (m.require_reply ? 2 : 0);
      let best = null;
      for (const m of pendingInbound) {
        if (!best) { best = m; continue; }
        const sm = score(m);
        const sb = score(best);
        if (sm > sb || (sm === sb && String(m.created_at) >= String(best.created_at))) best = m;
      }
      msg.reply_to = best.id;
    }
  }

  const paused = breaker.isPaused(state, sender.session_id, target.session_id);
  const softCooldown = paused && breaker.isSoftCooldown(state, sender.session_id, target.session_id);
  if (paused) {
    msg.status = 'paused_by_limit';
    msg.paused_reason = softCooldown ? 'breaker_cooldown' : 'breaker';
    msg.transitions.push({ status: 'paused_by_limit', at: now, reason: msg.paused_reason });
  }
  messages.push(msg);
  if (idemKey) {
    state.idempotency = state.idempotency || {};
    state.idempotency[idemKey] = { msg_id: msg.id, at: now, from: fromId, to: target.session_id };
    purgeOldIdempotency();
  }
  try {
    store.saveMessages();
    store.saveState();
  } catch (e) {
    // 落盘失败：回滚内存里的新消息、幂等记录与 standby 唤醒标记，并把磁盘 best-effort 同步回一致状态
    const idx = messages.indexOf(msg);
    if (idx >= 0) messages.splice(idx, 1);
    if (idemKey && state.idempotency) delete state.idempotency[idemKey];
    if (wokeStandby) target.status = 'standby';
    try { store.saveMessages(); store.saveState(); } catch (e2) { /* ignore */ }
    log(`send persist failed ${msg.id}: ${e && e.message}`);
    return { status: 500, body: { error: 'persist_failed', message: e && e.message ? e.message : String(e) } };
  }
  log(`send ${msg.id} ${sender.session_id}->${target.session_id} status=${msg.status}${wokeStandby ? ' woke_standby' : ''}${idemKey ? ' idem=' + rawIdemKey.slice(0, 12) : ''}`);

  if (paused) {
    if (softCooldown) {
      scheduleBreakerCooldown(pair);
    } else if (msg.reply_to && waiters.has(msg.reply_to)) {
      // 硬熔断暂停的回复立即通知 waiter（D11）
      notifyWaitersReplyPaused(msg);
    }
  } else {
    // 有 waiter 在等这条回复时（D3：无论目标是 Grok 还是其它 MCP 客户端），直接 claim + delivered('mcp-wait-reply')，
    // 让阻塞在 bridge_wait_reply 里的调用方立即拿到回复（Grok 互聊调 wait_reply 也不会死锁）。
    if (msg.reply_to && waiters.has(msg.reply_to) && msg.status === 'queued') {
      const token = claimMessage(msg, 'mcp-wait-reply', cfg.claimLeaseMs);
      if (token) markDelivered(msg, 'mcp-wait-reply', { token, read: true });
    }
    pump();
  }

  return {
    status: 200,
    body: {
      ok: true,
      message: msgPublic(msg),
      message_id: msg.id,
      to: brief(target),
      woke_standby: wokeStandby,
      paused_by_limit: paused,
      pair: pairSummary(pair),
      note: paused
        ? (softCooldown
          ? `该会话对已连续自动互聊 ${pair.auto_rounds} 条，进入软冷却，将于 ${pair.cooldown_until} 自动放行继续（累计 ${pair.total_auto_rounds}/${breaker.effectiveHardLimit(cfg)} 条）。`
          : `该会话对已累计自动互聊 ${pair.total_auto_rounds || pair.auto_rounds} 条并触发硬熔断，消息暂存为 paused_by_limit；人工插话或运行 scripts/breaker.js resume 放行后才会投递。`)
        : (isGrokTarget(target)
          ? '已入队并触发事件驱动投递（空闲走唤醒，忙态等 Stop Hook 秒接）。'
          : (isCodexTarget(target)
            ? '已入队，若目标 Codex 窗口已在桌面打开且空闲，将经官方 codex queue --resume 自动送入该窗口；否则等待对方取信。'
            : '已入队，对方通过 bridge_inbox / bridge_wait_reply 长连接取走。'))
    }
  };
}

function handleInbox(query) {
  doImport();
  const sid = String(query.session_id || '').trim();
  if (!sid) return { status: 400, body: { error: 'session_id 必填' } };
  let session = store.findSession(sid);
  if (!session) {
    session = ensureSession(sid, { client: query.client || 'other', cwd: query.cwd || '', status: 'active', source: 'inbox' });
    store.saveState();
  }
  const unreadOnly = query.unread_only === 'true' || query.unread_only === '1';
  const isGrok = isGrokClient(session);
  const mine = messages
    .filter((m) => m.to === session.session_id)
    .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
  // #7：消费前统计未读，避免本次取走的消息把 unread_count 归零
  const unreadBefore = mine.filter((m) => (m.status === 'delivered' && !m.read_at) || (!isGrok && m.status === 'queued')).length;
  const out = [];
  const pairsToPause = new Map();
  let changed = false;
  for (const m of mine) {
    if (m.status === 'paused_by_limit' || m.status === 'failed') {
      if (!unreadOnly) out.push(msgPublic(m));
      continue;
    }
    if (!isGrok && m.status === 'queued') {
      const token = claimMessage(m, 'mcp-inbox', cfg.claimLeaseMs);
      if (token) {
        const br = markDelivered(m, 'mcp-inbox', { token, read: true, deferPause: true });
        if (br && br.paused) pairsToPause.set(breaker.pairKey(m.from, m.to), [m.from, m.to]);
        changed = true;
      }
      out.push(msgPublic(m));
      continue;
    }
    if (m.status === 'delivered') {
      if (unreadOnly && m.read_at) continue;
      if (!m.read_at) { m.read_at = nowIso(); changed = true; }
      out.push(msgPublic(m));
      continue;
    }
    // queued/claimed 的 Grok 消息还没投递，不进收件箱正文，放进 pending 计数
  }
  for (const [a, b] of pairsToPause.values()) {
    pausePairMessages(a, b);
  }
  if (changed) { store.saveMessages(); store.saveState(); }
  const pausedPairs = [];
  for (const p of Object.values(state.pairs)) {
    if (!Array.isArray(p.sessions) || !p.sessions.includes(session.session_id)) continue;
    if (p.paused || p.auto_rounds || p.total_auto_rounds) {
      pausedPairs.push(Object.assign({
        other: p.sessions.find((x) => x !== session.session_id),
        paused_at: p.paused_at || null
      }, pairSummary(p)));
    }
  }
  const queuedCount = mine.filter((m) => m.status === 'queued' || m.status === 'claimed' || m.status === 'queued_in_app').length;
  return {
    status: 200,
    body: {
      ok: true,
      session_id: session.session_id,
      aliases: session.aliases,
      status: session.status,
      unread_count: unreadBefore,
      queued_count: queuedCount,
      messages: out.slice(-50),
      breaker: { limit: cfg.breakerLimit, paused_pairs: pausedPairs }
    }
  };
}

function handleResume(body) {
  doImport();
  const target = body.target || body.session_id || body.alias || 'all';
  const pairKeys = [];
  const sessionIds = [];
  if (target === 'all') {
    for (const p of Object.values(state.pairs)) {
      if (p.auto_rounds || p.total_auto_rounds || p.paused || p.paused_by_limit) pairKeys.push(p.pair_key);
    }
    for (const p of Object.values(state.pairs)) if (p.paused || p.paused_by_limit) (p.sessions || []).forEach((x) => sessionIds.push(x));
    for (const p of Object.values(state.pairs)) {
      clearTimer('brcool:' + p.pair_key);
      breaker.resetPair(p, 'resume_all');
    }
  } else if (String(target).includes('|')) {
    if (state.pairs[target]) {
      pairKeys.push(target);
      clearTimer('brcool:' + target);
      breaker.resetPair(state.pairs[target], 'resume');
    } else return { status: 404, body: { error: 'pair not found', pair_key: target } };
  } else {
    const r = resolveTarget(target, true);
    if (r.error) return { status: 404, body: r };
    const sid = r.session.session_id;
    sessionIds.push(sid);
    const touched = breaker.resetPairsForSession(state, sid, 'resume');
    for (const t of touched) {
      clearTimer('brcool:' + t.pair_key);
      pairKeys.push(t.pair_key);
    }
  }
  const released = breaker.releasePausedMessages(store, pairKeys, sessionIds);
  store.saveState();
  store.saveMessages();
  log(`breaker resume target=${target} pairs=${pairKeys.join(',')} released=${released}`);
  pump();
  return { status: 200, body: { ok: true, resumed_pairs: pairKeys, released_messages: released } };
}

function handleHookUserPrompt(body) {
  doImport();
  const sid = String(body.sessionId || body.session_id || '').trim();
  if (!sid) return {};
  const s = ensureSession(sid, { client: 'grok', cwd: body.cwd || '', status: 'active', source: 'hook' });
  if (s.status === 'standby') s.status = 'active';
  s.last_hook_at = nowIso();
  if (s.archived) { s.archived = false; s.revived = true; } // 用户在该会话里说话 → 显式取回
  const promptId = String(body.promptId || body.prompt_id || `turn-${Date.now()}`);
  clearTimer('cooldown:' + sid);
  clearTimer('recheck:' + sid);
  clearBusy(s);
  s.busy = true;
  s.busy_since = nowIso();
  s.busy_prompt_id = promptId;
  s.busy_owner = 'hook';
  s.awaiting_continuation = false;
  s.last_active_at = nowIso();
  s.turn = { prompt_id: promptId, blocks: 0 };
  const prompt = String(body.prompt || '');
  const injection = /\[grok-chat-bridge msg=([A-Za-z0-9_-]+)\]/.exec(prompt);
  let human = !injection;
  if (injection) {
    const m = store.findMessage(injection[1]);
    // 消息卡片已经进入会话上下文（UserPromptSubmit 已触发）：此刻即视为 delivered，
    // 这样对方回合内回复时能正确串联 reply_to，且唤醒子进程退出时不会重复投递。
    // queued_in_app（桌面 app 外部队列）：正是靠这次回调确认 delivered（高危 #2）。
    if (m && m.to === sid && (m.status === 'claimed' || m.status === 'queued_in_app')) {
      let via;
      if (m.status === 'queued_in_app') via = 'grok-session-send';
      else if (m.claimed_by === 'daemon') via = isDesktopSession(s) ? 'grok-session-send' : 'grok-cli';
      else via = m.claimed_by || 'hook';
      markDelivered(m, via, { read: true });
    }
    log(`hook user-prompt auto-injection ${injection[1]} sid=${sid} msg_status=${m ? m.status : 'missing'}`);
  } else {
    // 人工插话：重置该会话相关的熔断对，并释放被熔断暂停的消息
    const touched = breaker.resetPairsForSession(state, sid, 'human_interject');
    const keys = touched.map((t) => {
      clearTimer('brcool:' + t.pair_key);
      return t.pair_key;
    });
    const released = breaker.releasePausedMessages(store, keys, [sid]);
    log(`hook user-prompt human sid=${sid} reset_pairs=${keys.join(',')} released=${released} prompt=${prompt.slice(0, 80).replace(/\n/g, ' ')}`);
  }
  store.saveState();
  store.saveMessages();
  setTimer('pumpafterhook:' + sid, () => pump(), 50);
  return { human, ok: true };
}

/**
 * Stop Hook 准备阶段：返回 { status, body, commit?, rollback? }。
 * commit 在 HTTP 响应写成功（res 'finish'）后才把消息置 delivered；
 * 响应没送达（连接断开）则 rollback：消息放回队列、会话续写状态清掉，避免消息假投递丢失（D13）。
 */
function prepareHookStop(body) {
  doImport();
  const sid = String(body.sessionId || body.session_id || '').trim();
  if (!sid) return { status: 200, body: {} };
  const s = ensureSession(sid, { client: 'grok', cwd: body.cwd || '', status: 'active', source: 'hook' });
  s.last_hook_at = nowIso();
  const reason = body.reason === undefined ? 'end_turn' : String(body.reason);
  if (reason !== 'end_turn') {
    // 忽略 reason=shutdown / channel_closed 等会话结束类 Stop 的 block 能力，但要把会话状态收尾（D9）
    clearBusy(s);
    s.last_active_at = nowIso();
    store.saveState();
    setTimer('pumpafterstop:' + sid, () => pump(), 50);
    return { status: 200, body: {} };
  }
  clearTimer('recheck:' + sid);
  clearTimer('stale:' + sid);
  s.busy = false;
  s.busy_prompt_id = null;
  s.busy_since = null;
  s.busy_owner = null;
  s.awaiting_continuation = false;
  s.awaiting_owner = null;
  s.last_active_at = nowIso();
  const promptId = String(body.promptId || body.prompt_id || (s.turn && s.turn.prompt_id) || `turn-${Date.now()}`);
  if (!s.turn || s.turn.prompt_id !== promptId) s.turn = { prompt_id: promptId, blocks: 0 };

  // 高危 #2：本会话有消息已交给桌面 app 外部队列等确认 → 当前 turn 的 Stop 正常放行，不插队投递后续消息，
  // 让当前 turn 结束，app 才会按 FIFO 处理排队中的卡片（UserPromptSubmit 回调再确认 delivered）。
  if (hasQueuedInApp(sid)) {
    store.saveState();
    log(`hook stop ${sid} pass-through (queued_in_app pending)`);
    return { status: 200, body: {} };
  }

  // 桌面端可见投递模式：不走隐身 Stop Hook block，放行当前回合后由 pump 统一走官方 --session-send 进窗可见显示
  if (cfg.desktopPreferSessionSend && isDesktopSession(s)) {
    store.saveState();
    if (messages.some((m) => m.to === sid && m.status === 'queued')) {
      log(`hook stop ${sid} pass-through (desktopPreferSessionSend -> pump)`);
      setTimer('pumpafterstop:' + sid, () => pump(), 120);
    }
    return { status: 200, body: {} };
  }

  // 自己最多 block 7 次：保证 Grok 还有余量再触发一次 Stop Hook 正常收尾（原生上限 8 次续写）
  if (s.turn.blocks >= MAX_STOP_BLOCKS_PER_TURN) {
    store.saveState();
    log(`hook stop ${sid} turn_blocks_cap_reached blocks=${s.turn.blocks}`);
    s.cooldown_until = Date.now() + 800;
    setTimer('cooldown:' + sid, () => pump(), 850);
    return { status: 200, body: {} };
  }

  const msg = pickQueuedFor(sid);
  if (!msg) {
    store.saveState();
    // 给 headless 子进程一点退出稳定时间，避免紧接着再开 -p -r 抢同一会话
    s.cooldown_until = Date.now() + 1200;
    setTimer('cooldown:' + sid, () => {
      const cur = store.findSession(sid);
      if (cur) cur.cooldown_until = 0;
      pump();
    }, 1250);
    return { status: 200, body: {} };
  }

  const token = claimMessage(msg, 'stop-hook', Math.max(cfg.claimLeaseMs, 60000));
  if (!token) {
    store.saveState();
    return { status: 200, body: {} };
  }
  s.turn.blocks += 1;
  s.busy = true;
  s.busy_since = nowIso();
  s.busy_prompt_id = promptId;
  s.busy_owner = 'hook';
  s.awaiting_continuation = true;
  // 归属：daemon 自己拉起的唤醒子进程仍在跑（CLI）→ wake；交互式 CLI / 桌面会话 → hook
  s.awaiting_owner = s.wake_in_flight ? 'wake' : 'hook';
  armAwaitingWatchdog(s);
  store.saveState();
  const card = buildCard(msg);
  log(`hook stop ${sid} block msg=${msg.id} block#${s.turn.blocks} prompt=${promptId}`);
  return {
    status: 200,
    body: { decision: 'block', reason: card },
    commit: () => {
      if (msg.status === 'claimed' && msg.claim_token === token) {
        markDelivered(msg, 'stop-hook', { token, read: true });
        log(`hook stop commit msg=${msg.id} sid=${sid}`);
      } else {
        log(`WARN hook stop commit skipped msg=${msg.id} status=${msg.status}`);
      }
    },
    rollback: () => {
      if (msg.status === 'claimed' && msg.claim_token === token) {
        requeueMessage(msg, 'hook_response_failed', { attempt: false });
      }
      const cur = store.findSession(sid);
      if (cur) {
        if (cur.turn && cur.turn.prompt_id === promptId) cur.turn.blocks = Math.max(0, (cur.turn.blocks || 1) - 1);
        clearBusy(cur);
        store.saveState();
      }
      log(`hook stop rollback msg=${msg.id} sid=${sid}`);
      setTimer('pumpafterrollback:' + sid, () => pump(), 80);
    }
  };
}

function handleHookTurnEnd(body) {
  doImport();
  const sid = String(body.sessionId || body.session_id || '').trim();
  if (!sid) return {};
  const s = store.findSession(sid);
  if (s) {
    clearBusy(s);
    s.last_active_at = nowIso();
    s.last_hook_at = nowIso();
    store.saveState();
    log(`hook turn-end ${sid} (${body.hookEventName || body.hook_event_name || ''}${body.reason ? ':' + body.reason : ''})`);
    setTimer('pumpafterturn:' + sid, () => pump(), 80);
  }
  return {};
}

function handleHookSessionStart(body) {
  doImport();
  const sid = String(body.sessionId || body.session_id || '').trim();
  if (!sid) return {};
  const s = ensureSession(sid, {
    client: 'grok',
    cwd: body.cwd || body.workspaceRoot || '',
    status: 'active',
    source: 'session_start'
  });
  s.last_active_at = nowIso();
  s.last_hook_at = nowIso();
  store.saveState();
  log(`hook session-start ${sid} source=${body.source || ''} cwd=${s.cwd}`);
  setTimer('pumpaftersession:' + sid, () => pump(), 100);
  return {};
}

/* ------------------------------------------------------------------ */
/* HTTP 服务                                                           */
/* ------------------------------------------------------------------ */

function buildBody(req, res) {
  return readBody(req).then((body) => {
    const p = req._path;
    if (req._hookEndpoint === 'stop') {
      const r = prepareHookStop(body);
      if (r.commit || r.rollback) {
        let settled = false;
        const settle = (ok) => {
          if (settled) return;
          settled = true;
          try { if (ok) { if (r.commit) r.commit(); } else if (r.rollback) r.rollback(); } catch (e) { log('stop hook settle error', e && e.stack || e); }
        };
        res.once('finish', () => settle(true));
        res.once('close', () => settle(false));
      }
      return json(res, r.status || 200, r.body);
    }
    if (req._hookEndpoint === 'session-start') return json(res, 200, handleHookSessionStart(body));
    if (req._hookEndpoint === 'user-prompt') return json(res, 200, handleHookUserPrompt(body));
    if (req._hookEndpoint === 'turn-end') return json(res, 200, handleHookTurnEnd(body));
    if (req._hookEndpoint === 'session-end') return json(res, 200, handleHookTurnEnd(body));
    if (p === '/v1/wait-reply') return handleWaitReply(body, req, res);
    if (p === '/v1/sessions/register') { const r = handleRegister(body); return json(res, r.status, r.body); }
    if (p === '/v1/sessions/claim-alias') { const r = handleClaimAlias(body); return json(res, r.status, r.body); }
    if (p === '/v1/send') { const r = handleSend(body); return json(res, r.status, r.body); }
    if (p === '/v1/breaker/resume') { const r = handleResume(body); return json(res, r.status, r.body); }
    return json(res, 404, { error: 'not found' });
  }).catch((e) => {
    json(res, 400, { error: e.message || String(e) });
  });
}

const server = http.createServer((req, res) => {
  let url;
  try { url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`); } catch (e) { return json(res, 400, { error: 'bad url' }); }
  const p = url.pathname;
  req._path = p;
  req._hookEndpoint = null;
  if (HOOK_PREFIX && p.startsWith(HOOK_PREFIX)) {
    const ep = p.slice(HOOK_PREFIX.length);
    if (HOOK_EVENTS.has(ep)) req._hookEndpoint = ep;
  }

  if (req.method === 'GET' && p === '/v1/health') {
    return json(res, 200, { ok: true, pid: process.pid, version: VERSION, startedAt: STARTED, port: cfg.port });
  }

  const isHook = !!req._hookEndpoint;
  if (isHook) {
    if (!isLoopback(req)) return json(res, 403, { error: 'loopback only' });
    if (req.headers.origin) return json(res, 403, { error: 'origin not allowed' });
    const ct = String(req.headers['content-type'] || '').toLowerCase();
    if (req.method !== 'POST' || !ct.includes('application/json')) return json(res, 415, { error: 'application/json required' });
  } else {
    if (!isLoopback(req)) return json(res, 403, { error: 'loopback only' });
    const tok = String(req.headers['x-bridge-token'] || '');
    const a = Buffer.from(tok);
    const b = Buffer.from(runtimeToken);
    if (!runtimeToken || a.length !== b.length || !crypto.timingSafeEqual(a, b)) return json(res, 401, { error: 'unauthorized' });
  }

  if (req.method === 'GET') {
    if (p === '/v1/debug/state') {
      const byStatus = {};
      for (const m of messages) byStatus[m.status] = (byStatus[m.status] || 0) + 1;
      const ss = Object.values(state.sessions);
      return json(res, 200, {
        ok: true,
        pid: process.pid,
        version: VERSION,
        port: cfg.port,
        startedAt: STARTED,
        sessions: {
          total: ss.length,
          active: ss.filter((s) => s.status === 'active' && !s.archived).length,
          standby: ss.filter((s) => s.status === 'standby' && !s.archived).length,
          archived: ss.filter((s) => s.archived).length
        },
        messages: byStatus,
        pairs: Object.values(state.pairs).map((p) => Object.assign({
          sessions: p.sessions,
          paused_at: p.paused_at || null
        }, pairSummary(p))),
        active_states: ss.filter((s) => s.busy || s.awaiting_continuation || s.wake_in_flight).slice(0, 50).map((s) => ({
          session_id: s.session_id,
          client: s.client,
          busy: !!s.busy,
          busy_prompt_id: s.busy_prompt_id || null,
          awaiting_continuation: !!s.awaiting_continuation,
          wake_in_flight: !!s.wake_in_flight,
          desktop_session_id: s.desktop_session_id || null
        })),
        claimed_messages: messages.filter((m) => m.status === 'claimed').map((m) => ({ id: m.id, claimed_by: m.claimed_by, claim_expires_at: m.claim_expires_at, claim_pid: m.claim_pid || null }))
      });
    }
    if (p === '/v1/sessions') { const r = handleListSessions({ all: url.searchParams.get('all') || '', cwd_filter: url.searchParams.get('cwd_filter') || '' }); return json(res, r.status, r.body); }
    if (p === '/v1/inbox') return (() => { const r = handleInbox({ session_id: url.searchParams.get('session_id') || '', unread_only: url.searchParams.get('unread_only') || '', client: url.searchParams.get('client') || '', cwd: url.searchParams.get('cwd') || '' }); return json(res, r.status, r.body); })();
    if (p.startsWith('/v1/messages/')) {
      const m = store.findMessage(decodeURIComponent(p.slice('/v1/messages/'.length)));
      if (!m) return json(res, 404, { error: 'message not found' });
      return json(res, 200, { ok: true, message: msgPublic(m) });
    }
    return json(res, 404, { error: 'not found' });
  }

  if (req.method === 'POST') {
    if (p === '/v1/admin/shutdown') {
      return readBody(req).then(() => {
        json(res, 200, { ok: true, shutting_down: true });
        setImmediate(() => shutdown('admin_shutdown'));
      }).catch(() => json(res, 400, { error: 'bad body' }));
    }
    return buildBody(req, res);
  }

  return json(res, 404, { error: 'not found' });
});

server.requestTimeout = 0;
server.headersTimeout = 65000;
server.keepAliveTimeout = 65000;

/* ------------------------------------------------------------------ */
/* 运行时文件 / 单实例锁                                                */
/* ------------------------------------------------------------------ */

function writeRuntime() {
  runtimeToken = crypto.randomBytes(24).toString('hex');
  fs.writeFileSync(cfg.runtimePath, JSON.stringify({ port: cfg.port, host: cfg.host, token: runtimeToken, pid: process.pid, version: VERSION, startedAt: STARTED }, null, 2), { encoding: 'utf8', mode: 0o600 });
}

function removeRuntime() {
  try {
    const rt = JSON.parse(fs.readFileSync(cfg.runtimePath, 'utf8'));
    if (rt && rt.pid === process.pid) fs.unlinkSync(cfg.runtimePath);
  } catch (e) { /* ignore */ }
}

function parseLockHolder() {
  try {
    const h = JSON.parse(fs.readFileSync(LOCK_PATH, 'utf8'));
    return h && typeof h === 'object' ? h : null;
  } catch (e) { return null; }
}

/** 不支持硬链接的平台退化路径（极小窗口：wx 创建后立刻写入完整 JSON）。 */
function acquireLockFallback(payload) {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const fd = fs.openSync(LOCK_PATH, 'wx');
      try { fs.writeSync(fd, payload); } finally { fs.closeSync(fd); }
      return { ok: true };
    } catch (e) {
      if (e.code !== 'EEXIST') return { ok: true, warn: e.message };
      const holder = parseLockHolder();
      if (holder && holder.pid && holder.pid !== process.pid && pidAlive(holder.pid)) return { ok: false, holder };
      try { fs.unlinkSync(LOCK_PATH); } catch (e2) { /* ignore */ }
    }
  }
  return { ok: false, holder: null };
}

function acquireLock() {
  const payload = JSON.stringify({ pid: process.pid, startedAt: STARTED, port: cfg.port, dataDir: cfg.dataDir });
  for (let attempt = 0; attempt < 4; attempt++) {
    const tmp = `${LOCK_PATH}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    try { fs.writeFileSync(tmp, payload, { mode: 0o600 }); } catch (e) { return { ok: true, warn: e.message }; }
    try {
      // 先把完整 JSON 写进临时文件，再原子 link 到锁路径：任何进程读到的锁文件都是完整的（消除 open->write 竞态 N2）
      fs.linkSync(tmp, LOCK_PATH);
      try { fs.unlinkSync(tmp); } catch (e) { /* ignore */ }
      return { ok: true };
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch (e2) { /* ignore */ }
      if (e.code === 'EPERM' || e.code === 'ENOSYS' || e.code === 'EXDEV' || e.code === 'EACCES' || e.code === 'EINVAL') {
        return acquireLockFallback(payload);
      }
      if (e.code !== 'EEXIST') return { ok: true, warn: e.message };
      const holder = parseLockHolder();
      if (holder && holder.pid && holder.pid !== process.pid && pidAlive(holder.pid)) {
        return { ok: false, holder };
      }
      // stale 锁：rename 到唯一名再删，避免删到别人刚建的新锁
      const staleName = `${LOCK_PATH}.stale.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString('hex')}`;
      try {
        fs.renameSync(LOCK_PATH, staleName);
        try { fs.unlinkSync(staleName); } catch (e3) { /* ignore */ }
      } catch (e3) { /* 已被别的进程清理，重试 */ }
    }
  }
  return { ok: false, holder: null };
}

function releaseLock() {
  try {
    const holder = JSON.parse(fs.readFileSync(LOCK_PATH, 'utf8'));
    if (holder && holder.pid === process.pid) fs.unlinkSync(LOCK_PATH);
  } catch (e) { /* ignore */ }
}

/* ------------------------------------------------------------------ */
/* 关闭（先杀唤醒子进程、等退出，再回收认领）                              */
/* ------------------------------------------------------------------ */

function shutdown(reason) {
  if (shutdownPromise) return shutdownPromise;
  shuttingDown = true;
  log(`shutdown (${reason})`);
  shutdownPromise = (async () => {
    for (const t of timers.values()) clearTimeout(t);
    timers.clear();

    const waits = [];
    for (const [, w] of Array.from(activeWakes)) {
      waits.push(new Promise((resolve) => {
        let done = false;
        const fin = () => { if (done) return; done = true; resolve(); };
        if (w.child) {
          w.child.once('exit', fin);
          w.child.once('error', fin);
          try { w.child.kill(); } catch (e) { /* ignore */ }
          if (w.child.exitCode !== null) fin();
        } else fin();
        const t = setTimeout(fin, 3000);
        if (t.unref) t.unref();
      }));
    }
    await Promise.all(waits);
    for (const [msgId, w] of Array.from(activeWakes)) {
      const m = store.findMessage(msgId);
      if (m && m.status === 'claimed' && m.claim_token === w.token) requeueMessage(m, 'daemon_shutdown', { attempt: false });
    }
    activeWakes.clear();
    for (const s of Object.values(state.sessions)) { s.wake_in_flight = false; s.wake_token = null; }
    for (const set of waiters.values()) {
      for (const w of Array.from(set)) {
        if (!w.done) {
          w.done = true;
          clearTimeout(w.timer);
          try { json(w.res, 503, { ok: false, error: 'daemon shutting down' }); } catch (e) { /* ignore */ }
        }
      }
    }
    waiters.clear();
    try { store.saveAll(); } catch (e) { /* ignore */ }
    removeRuntime();
    releaseLock();
    try { server.close(); } catch (e) { /* ignore */ }
    setTimeout(() => process.exit(0), 60);
  })();
  return shutdownPromise;
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('uncaughtException', (e) => { log('uncaughtException', e && e.stack || e); });
process.on('unhandledRejection', (e) => { log('unhandledRejection', e && e.stack || e); });

server.on('error', (e) => {
  log('server error', e && e.stack || e);
  if (e && e.code === 'EADDRINUSE') {
    releaseLock();
    process.exit(0);
  }
  releaseLock();
  process.exit(1);
});

/* ------------------------------------------------------------------ */
/* 启动                                                                 */
/* ------------------------------------------------------------------ */

(function start() {
  const lock = acquireLock();
  if (!lock.ok) {
    log(`another daemon already owns dataDir (pid=${lock.holder ? lock.holder.pid : '?'}); refusing to start`);
    process.exit(3);
  }
  if (!cfg.hookToken) {
    log('WARN hookToken 未配置：Hook 端点不可用，请运行 scripts/setup.js 生成 hookToken 并重新安装/生成 hooks.json');
  }

  // 重启后 Hook 的 busy 状态不可信：清空运行时标记，重新从磁盘导入会话
  for (const s of Object.values(state.sessions)) {
    s.busy = false;
    s.busy_since = null;
    s.busy_prompt_id = null;
    s.busy_owner = null;
    s.wake_in_flight = false;
    s.wake_token = null;
    s.awaiting_continuation = false;
    s.awaiting_owner = null;
    s.turn = null;
    s.cooldown_until = 0;
  }

  // 上次遗留的 claimed / queued_in_app：不盲 requeue，沿用租约；旧唤醒进程已死才立即安全回收。
  // 高危 D：绝不向旧 claim_pid 盲发 SIGTERM（Windows 上 PID 复用可能误杀无关应用）；
  // 本进程此刻不持有任何旧子进程句柄，其余一律等 claim_expires_at 到期后由 pump 回收。
  for (const m of messages) {
    if (m.status === 'claimed') {
      if (m.claim_pid) {
        if (pidAlive(m.claim_pid)) {
          log(`startup: old wake pid ${m.claim_pid} still alive for ${m.id}; not signalling it, waiting for lease ${m.claim_expires_at}`);
        } else {
          requeueMessage(m, 'recovered_dead_wake', { attempt: false });
          continue;
        }
      }
      scheduleClaimRecovery(m);
    } else if (m.status === 'queued_in_app') {
      scheduleClaimRecovery(m);
    } else {
      m.claim_pid = null;
    }
  }
  doImport(true);
  store.saveAll();

  server.listen(cfg.port, cfg.host, () => {
    writeRuntime();
    log(`daemon listening http://${cfg.host}:${cfg.port} pid=${process.pid}`);
    for (const p of Object.values(state.pairs)) {
      if (p.paused && !p.hard_paused && p.cooldown_until) scheduleBreakerCooldown(p);
    }
    pump();
  });
})();
