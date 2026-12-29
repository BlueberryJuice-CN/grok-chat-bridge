#!/usr/bin/env node
'use strict';

/**
 * 离线单元/集成测试（不调用任何 LLM、不接触全局配置、不碰真实 Grok）：
 *  - 临时 dataDir + 随机端口 + 临时 grok 会话目录/桌面目录启动独立总机
 *  - 唤醒子进程全部走 tests/mock-grok.js（grokRunner / grokAppRunner 注入）
 *  - 覆盖：消息状态机/别名/熔断/Stop Hook/D3 waiter 快路径/D8 reply_to/D11 暂停回复通知/
 *          D1 续写不误投/D4 stale 重查/D2 exit+兜底收尾/D6 严格 sessionId/D7 升级桌面/
 *          S2 日志容忍/S6 幂等/S8 归档跳过/D10 单实例锁/D5 关机回收与重启恢复
 */

const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { spawn } = require('child_process');
const { loadConfig } = require('../lib/config');
const codexHud = require('../daemon/codex-hud');
const lockUtil = require('../daemon/lock');
const { httpJson } = require('../lib/client');

const ROOT = path.resolve(__dirname, '..');
const TMP = path.join(ROOT, 'tmp', 'unit-' + Date.now());
const DATA = path.join(TMP, 'data');
const MOCK_DIR = path.join(TMP, 'mock');
const GROK_HOME = path.join(TMP, 'grok-home');
const DESKTOP_DIR = path.join(TMP, 'desktop');
for (const d of [DATA, MOCK_DIR, path.join(GROK_HOME, 'sessions'), DESKTOP_DIR]) fs.mkdirSync(d, { recursive: true });
const PORT = 18100 + Math.floor(Math.random() * 400);
const HOOK_TOKEN = 'unit-hook-token-0123456789';
const MOCK_SCRIPT = path.join(__dirname, 'mock-grok.js');
const NODE_BIN = process.execPath;
const CFG_PATH = path.join(TMP, 'config.test.json');
const cfgObj = {
  port: PORT,
  dataDir: DATA,
  grokHome: GROK_HOME,
  grokSessionsDir: path.join(GROK_HOME, 'sessions'),
  desktopDataDir: DESKTOP_DIR,
  grokBin: '',
  grokAppBin: '',
  disableGrokDetection: true,
  grokRunner: [NODE_BIN, MOCK_SCRIPT],
  grokAppRunner: [NODE_BIN, MOCK_SCRIPT],
  grokEnv: { MOCK_DIR },
  grokWakeArgs: [],
  proxy: '',
  hookToken: HOOK_TOKEN,
  breakerLimit: 8,
  busyFallbackMs: 1000, // 注意：lib/config.js 下限为 1000ms
  wakeTimeoutMs: 5000, // 注意：lib/config.js 下限为 5000ms
  staleBusyMs: 1500,     // 测试用短窗口；生产默认 max(120000, wakeTimeoutMs)
  staleRecheckMs: 250,
  appQueueLeaseMs: 1200,
  claimLeaseMs: 3000,
  maxDeliverAttempts: 3,
  defaultWaitTimeoutS: 2,
  maxWaitTimeoutS: 8,
  scanTtlMs: 0
};
fs.writeFileSync(CFG_PATH, JSON.stringify(cfgObj, null, 2));
process.env.BRIDGE_CONFIG = CFG_PATH;
const cfg = loadConfig();
assert.strictEqual(cfg.port, PORT);
assert.strictEqual(cfg.grokBin, '', 'disableGrokDetection 后不应探测真实 grok');
assert.strictEqual(cfg.wakeTimeoutMs, 5000, 'wakeTimeoutMs 下限 5000 生效（N5）');
assert.deepStrictEqual(cfg.grokRunner, [NODE_BIN, MOCK_SCRIPT]);

let daemon = null;
let rt = null;

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function startDaemon() {
  daemon = spawn(NODE_BIN, [path.join(ROOT, 'daemon', 'server.js')], {
    cwd: ROOT,
    env: Object.assign({}, process.env, { BRIDGE_CONFIG: CFG_PATH }),
    stdio: 'ignore',
    windowsHide: true
  });
  const deadline = Date.now() + 9000;
  while (Date.now() < deadline) {
    await sleep(100);
    try {
      const r = await httpJson(PORT, 'GET', '/v1/health', { timeoutMs: 800 });
      if (r.status === 200 && r.data && r.data.ok) {
        rt = JSON.parse(fs.readFileSync(cfg.runtimePath, 'utf8'));
        return;
      }
    } catch (e) { /* retry */ }
  }
  throw new Error('test daemon failed to start');
}

async function stopDaemon() {
  if (rt) {
    try { await httpJson(PORT, 'POST', '/v1/admin/shutdown', { token: rt.token, body: {}, timeoutMs: 2000 }); } catch (e) { /* ignore */ }
  }
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (daemon && daemon.exitCode !== null) break;
    try { await httpJson(PORT, 'GET', '/v1/health', { timeoutMs: 400 }); } catch (e) { break; }
    await sleep(80);
  }
  if (daemon && daemon.exitCode === null) { try { daemon.kill(); } catch (e) { /* ignore */ } }
}

async function api(method, pathname, body, timeoutMs) {
  return httpJson(PORT, method, pathname, { token: rt.token, body, timeoutMs: timeoutMs || 15000 });
}
function hook(ep, body) { return api('POST', `/v1/hook/${HOOK_TOKEN}/${ep}`, body); }
function flag(name, on) {
  const p = path.join(MOCK_DIR, name);
  try { if (on) fs.writeFileSync(p, '1'); else if (fs.existsSync(p)) fs.unlinkSync(p); } catch (e) { /* ignore */ }
}
function mockCalls() {
  try {
    return fs.readFileSync(path.join(MOCK_DIR, 'calls.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch (e) { return []; }
}
function mockCallsWith(...needles) {
  return mockCalls().filter((c) => needles.every((n) => c.argv.includes(n)));
}
function readMessagesFile() {
  try { return JSON.parse(fs.readFileSync(path.join(DATA, 'messages.json'), 'utf8')); } catch (e) { return []; }
}
function writeDesktopIndex(entries) {
  fs.writeFileSync(path.join(DESKTOP_DIR, 'sessions_index.json'), JSON.stringify(entries, null, 2));
}

async function waitUntil(fn, timeoutMs, label, interval = 80) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await sleep(interval);
  }
  throw new Error(`等待超时: ${label}`);
}

async function msgStatus(id) {
  const r = await api('GET', `/v1/messages/${id}`);
  return r.data && r.data.message;
}
async function debugState() {
  const r = await api('GET', '/v1/debug/state');
  return r.data;
}
async function activeState(sid) {
  const d = await debugState();
  return (d.active_states || []).find((s) => s.session_id === sid) || null;
}

let checks = 0;
function ok(cond, label) {
  checks++;
  if (!cond) throw new Error('断言失败: ' + label);
  console.log('  ✓ ' + label);
}
async function register(sid, client, extra) {
  const r = await api('POST', '/v1/sessions/register', Object.assign({ session_id: sid, client, status: 'active', cwd: TMP }, extra || {}));
  assert.strictEqual(r.status, 200, `register ${sid}: ${JSON.stringify(r.data)}`);
  return r.data.session;
}
async function claim(sid, alias, client, extra) {
  const r = await api('POST', '/v1/sessions/claim-alias', Object.assign({ session_id: sid, client: client || 'other', alias }, extra || {}));
  assert.strictEqual(r.status, 200, `claim ${alias}: ${JSON.stringify(r.data)}`);
  return r.data;
}
async function send(body) {
  return api('POST', '/v1/send', Object.assign({ from_client: 'other' }, body));
}

async function main() {
  await startDaemon();
  console.log('总机已启动 port=' + PORT + ' data=' + DATA);

  /* ============ A. 基础：别名 / standby / 状态机 / wait_reply / inbox ============ */
  console.log('\n[A] 基础状态机');
  await register('m-send', 'other');
  await register('m-a', 'other');
  await register('m-b', 'other');
  await claim('m-a', 'mock:甲', 'other', { stage: 'stage-a' });
  let r = await claim('m-b', 'mock:乙', 'other', { stage: 'stage-b' });
  ok(r.session.aliases.includes('mock:乙'), 'claim alias mock:乙');
  r = await api('POST', '/v1/sessions/claim-alias', { session_id: 'm-b', client: 'other', alias: 'mock:甲' });
  ok(r.status === 409 && r.data.error === 'alias_taken', '别名冲突不被覆盖 (409 alias_taken)');
  r = await api('POST', '/v1/sessions/claim-alias', { session_id: 'm-b', client: 'other', alias: 'mock:乙', status: 'standby' });
  ok(r.data.session.status === 'standby', 'mock:乙 切为 standby');
  r = await api('GET', '/v1/sessions');
  ok(!r.data.sessions.some((s) => s.session_id === 'm-b'), '默认列表隐藏 standby');
  r = await api('GET', '/v1/sessions?all=true');
  ok(r.data.sessions.some((s) => s.session_id === 'm-b' && s.status === 'standby'), 'all=true 列出 standby');

  // send → standby 精确别名唤醒 → 对方 inbox 取走
  r = await send({ from: 'm-send', to: 'mock:乙', text: '第一条短消息', stage: 'stage-b', files: [path.join(TMP, 'not-exist.md')], require_reply: true });
  ok(r.status === 200 && r.data.message.status === 'queued', 'send 到 standby 别名入队');
  ok(r.data.woke_standby === true && r.data.to.status === 'active', '精确别名点名唤醒 standby');
  const m1 = r.data.message_id;
  const waitP = api('POST', '/v1/wait-reply', { msg_id: m1, timeout_s: 6 });
  await sleep(120);
  r = await api('GET', '/v1/inbox?session_id=m-b&unread_only=true');
  ok(r.data.messages.length === 1 && r.data.messages[0].id === m1, 'inbox 取到消息');
  let mm = await msgStatus(m1);
  ok(mm.status === 'delivered' && mm.delivered_via === 'mcp-inbox', 'inbox 取信时原子认领并投递 (mcp-inbox)');
  ok(mm.transitions.map((t) => t.status).join('>') === 'queued>claimed>delivered', '状态迁移 queued>claimed>delivered');
  ok(mm.claimed_by === 'mcp-inbox', '记录认领者');
  r = await api('GET', '/v1/inbox?session_id=m-b&unread_only=true');
  ok(r.data.messages.length === 0, 'unread_only 第二次为空');
  r = await send({ from: 'm-b', to: 'm-send', text: '收到第一条', stage: 'stage-b' });
  ok(r.data.message.reply_to === m1, '回复自动关联 reply_to');
  const wr = await waitP;
  ok(wr.status === 200 && wr.data.replied === true && wr.data.reply && wr.data.reply.text === '收到第一条', 'wait_reply 长连接即时收到回复');
  ok(wr.data.reply.delivered_via === 'mcp-wait-reply', '回复通过 wait-reply 通道投递');
  r = await api('GET', '/v1/inbox?session_id=m-send&unread_only=true');
  ok(!r.data.messages.some((m) => String(m.text || '').startsWith('收到第一条')), 'wait_reply 已取走的回复不会在 unread inbox 重复');

  /* ============ B. 熔断器 8 轮 + 人工插话放行 ============ */
  console.log('\n[B] 熔断器');
  await api('POST', '/v1/breaker/resume', { target: 'all' });
  let deliveredCount = 0;
  for (let i = 1; i <= 8; i++) {
    const from = i % 2 === 1 ? 'm-a' : 'm-b';
    const to = i % 2 === 1 ? 'mock:乙' : 'mock:甲';
    r = await send({ from, to, text: `round ${i}`, stage: 'loop' });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.data.paused_by_limit, false, 'round ' + i + ' 不应已暂停');
    const inboxSid = i % 2 === 1 ? 'm-b' : 'm-a';
    const ib = await api('GET', `/v1/inbox?session_id=${inboxSid}&unread_only=true`);
    if (ib.data.messages.some((m) => m.text === `round ${i}`)) deliveredCount++;
  }
  ok(deliveredCount === 8, '前 8 条自动消息全部投递');
  let dbg = await debugState();
  let pairAB = dbg.pairs.find((p) => p.sessions.includes('m-a') && p.sessions.includes('m-b'));
  ok(pairAB && pairAB.paused === true && pairAB.paused_by_limit === true && pairAB.auto_rounds === 8, '第 8 轮后 pair 熔断');
  r = await send({ from: 'm-a', to: 'mock:乙', text: 'round 9', stage: 'loop' });
  ok(r.data.paused_by_limit === true && r.data.message.status === 'paused_by_limit', '第 9 条被暂存 paused_by_limit');
  const m9 = r.data.message_id;
  const wp = await api('POST', '/v1/wait-reply', { msg_id: m9, timeout_s: 2 });
  ok(wp.data.replied === false && wp.data.paused_by_limit === true, 'wait_reply 对熔断消息立即返回 paused_by_limit');
  // 用户插话放行
  r = await hook('user-prompt', { sessionId: 'm-a', prompt: '用户：继续跑', promptId: 'human-2', cwd: TMP });
  ok(r.data && r.data.human === true, 'hook 识别人类插话');
  mm = await msgStatus(m9);
  ok(mm.status === 'queued', '用户插话后熔断消息释放回 queued');
  dbg = await debugState();
  pairAB = dbg.pairs.find((p) => p.sessions.includes('m-a') && p.sessions.includes('m-b'));
  ok(pairAB.auto_rounds === 0 && pairAB.paused === false, '用户插话后 pair 计数清零、解除暂停');
  await hook('turn-end', { sessionId: 'm-a' });
  // 把 m-a 恢复成 other（hook 会把它当 grok 会话）
  await register('m-a', 'other');
  await register('m-b', 'other');

  /* ============ C. Stop Hook 秒接 + 延迟到响应写成功才 delivered ============ */
  console.log('\n[C] Stop Hook');
  r = await hook('session-start', { sessionId: 'g-hook', cwd: TMP, source: 'new' });
  ok(r.status === 200, 'hook session-start 登记');
  r = await hook('user-prompt', { sessionId: 'g-hook', prompt: '用户：开始测试', promptId: 'p-g1', cwd: TMP });
  ok(r.data.human === true && r.data.ok === true, 'hook user-prompt 标记 busy');
  r = await send({ from: 'm-send', to: 'g-hook', text: '给 g-hook 的第1条', stage: 's1' });
  const gh1 = r.data.message_id;
  ok(r.data.message.status === 'queued', '目标忙时只入队');
  r = await send({ from: 'm-send', to: 'g-hook', text: '给 g-hook 的第2条', stage: 's1' });
  const gh2 = r.data.message_id;
  r = await hook('stop', { sessionId: 'g-hook', reason: 'end_turn', promptId: 'p-g1', lastAssistantMessage: 'done1' });
  ok(r.data.decision === 'block' && r.data.reason.includes(`msg=${gh1}`), 'Stop Hook 认领第1条并返回 block 卡片');
  ok(r.data.reason.includes('stage=s1') && r.data.reason.includes('bridge_send'), '卡片含 stage 标签与回信提示');
  mm = await waitUntil(async () => { const s = await msgStatus(gh1); return s.status === 'delivered' ? s : null; }, 1500, 'stop commit gh1');
  ok(mm.delivered_via === 'stop-hook' && mm.claimed_by === 'stop-hook', '响应写成功后投递 (stop-hook)');
  const st1 = await activeState('g-hook');
  ok(st1 && st1.awaiting_continuation === true && st1.busy === true && st1.busy_prompt_id === 'p-g1', 'block 后 awaiting_continuation/busy 保持');
  r = await hook('stop', { sessionId: 'g-hook', reason: 'end_turn', promptId: 'p-g1', lastAssistantMessage: 'done2' });
  ok(r.data.decision === 'block' && r.data.reason.includes(`msg=${gh2}`), '第二次 Stop 拿到第 2 条（防重复）');
  await waitUntil(async () => (await msgStatus(gh2)).status === 'delivered', 1500, 'stop commit gh2');
  r = await hook('stop', { sessionId: 'g-hook', reason: 'end_turn', promptId: 'p-g1' });
  ok(r.data && Object.keys(r.data).length === 0, '无消息时 Stop Hook 放行（空对象）');
  const st2 = await activeState('g-hook');
  ok(!st2, '放行后 busy/awaiting 清空');
  r = await hook('stop', { sessionId: 'g-hook', reason: 'shutdown' });
  ok(r.data && Object.keys(r.data).length === 0, '忽略 reason=shutdown 的 Stop');

  /* ============ D. 同一 turn 自己最多 block 7 次（留 1 次余量让 Grok 收尾） ============ */
  console.log('\n[D] 同一 turn block 上限');
  await hook('session-start', { sessionId: 'g-cap', cwd: TMP, source: 'new' });
  await hook('user-prompt', { sessionId: 'g-cap', prompt: '用户：cap', promptId: 'p-cap', cwd: TMP });
  for (let i = 0; i < 9; i++) await send({ from: 'm-send', to: 'g-cap', text: `cap msg ${i}`, stage: 'cap' });
  let blocks = 0;
  for (let i = 0; i < 8; i++) {
    const sr = await hook('stop', { sessionId: 'g-cap', reason: 'end_turn', promptId: 'p-cap', lastAssistantMessage: 'x' + i });
    if (sr.data && sr.data.decision === 'block') blocks++;
    else break;
  }
  ok(blocks === 7, '同一 turn 最多 block 7 次（原生上限 8 次续写，留 1 次让 Stop 正常收尾）');
  await sleep(150);
  dbg = await debugState();
  ok((dbg.messages.queued || 0) >= 2, '剩余消息留在队列，不丢');
  const stCap = await activeState('g-cap');
  ok(!stCap, '第 8 次 Stop 放行后 awaiting/busy 已清空');

  /* ============ E. D3: Grok 调用 bridge_wait_reply 的 waiter 快路径 ============ */
  console.log('\n[E] D3 waiter 快路径（Grok 目标也放行）');
  await hook('session-start', { sessionId: 'g-wait', cwd: TMP, source: 'new' });
  await hook('user-prompt', { sessionId: 'g-wait', prompt: '用户：问一句', promptId: 'p-gw', cwd: TMP });
  r = await send({ from: 'g-wait', from_client: 'grok', to: 'mock:甲', text: '问题', stage: 'q', require_reply: true });
  const qid = r.data.message_id;
  ok(r.data.message.status === 'queued', 'Grok 发给 other 目标入队');
  await api('GET', '/v1/inbox?session_id=m-a&unread_only=true'); // mock:甲 取走问题
  ok((await msgStatus(qid)).status === 'delivered', 'mock:甲 已取走问题');
  const waitQ = api('POST', '/v1/wait-reply', { msg_id: qid, timeout_s: 5 });
  await sleep(120);
  r = await send({ from: 'm-a', to: 'g-wait', text: '答案', stage: 'q' });
  const rid = r.data.message_id;
  const wrQ = await waitQ;
  ok(wrQ.data.replied === true && wrQ.data.reply && wrQ.data.reply.text === '答案', 'Grok 忙态下 waiter 仍立即收到回复（不死锁）');
  mm = await msgStatus(rid);
  ok(mm.delivered_via === 'mcp-wait-reply' && mm.status === 'delivered', '回复走 mcp-wait-reply 快路径投递');
  ok((await activeState('g-wait')).busy === true, 'Grok 会话仍处于忙碌态（未误投第二张卡）');
  await hook('turn-end', { sessionId: 'g-wait' });

  /* ============ F. D8: reply_to 优先匹配 require_reply / waiter ============ */
  console.log('\n[F] D8 reply_to 优先匹配');
  await register('x-a', 'other');
  await register('x-b', 'other');
  r = await send({ from: 'x-a', to: 'x-b', text: 'X 无 require', stage: 'd8' });
  const X = r.data.message_id;
  await api('GET', '/v1/inbox?session_id=x-b&unread_only=true');
  r = await send({ from: 'x-a', to: 'x-b', text: 'Y 要回复', stage: 'd8', require_reply: true });
  const Y = r.data.message_id;
  await api('GET', '/v1/inbox?session_id=x-b&unread_only=true');
  r = await send({ from: 'x-b', to: 'x-a', text: '回复 Y', stage: 'd8' });
  ok(r.data.message.reply_to === Y, '多条未回消息时回复优先挂在 require_reply 的 Y 上');
  ok(r.data.message.reply_to !== X, '未错挂到旧消息 X');

  /* ============ G. D11: 回复被熔断暂停时 waiter 立即得到 paused_by_limit ============ */
  console.log('\n[G] D11 暂停回复通知 waiter');
  await register('p-a', 'other');
  await register('p-b', 'other');
  await api('POST', '/v1/breaker/resume', { target: 'all' });
  for (let i = 1; i <= 7; i++) {
    const from = i % 2 === 1 ? 'p-a' : 'p-b';
    const to = i % 2 === 1 ? 'p-b' : 'p-a';
    await send({ from, to, text: `pre ${i}`, stage: 'd11' });
    await api('GET', `/v1/inbox?session_id=${to}&unread_only=true`);
  }
  dbg = await debugState();
  let pairP = dbg.pairs.find((p) => p.sessions.includes('p-a') && p.sessions.includes('p-b'));
  ok(pairP && pairP.auto_rounds === 7 && pairP.paused === false, '7 轮后尚未熔断');
  r = await send({ from: 'p-a', to: 'p-b', text: 'M8 需要回复', stage: 'd11', require_reply: true });
  const M8 = r.data.message_id;
  ok(r.data.message.status === 'queued', 'M8 入队');
  const waitM8 = api('POST', '/v1/wait-reply', { msg_id: M8, timeout_s: 5 });
  await sleep(120);
  await api('GET', '/v1/inbox?session_id=p-b&unread_only=true'); // 第 8 条投递 → 熔断
  dbg = await debugState();
  pairP = dbg.pairs.find((p) => p.sessions.includes('p-a') && p.sessions.includes('p-b'));
  ok(pairP.paused === true && pairP.auto_rounds === 8, '第 8 条投递后 pair 熔断');
  const t0 = Date.now();
  r = await send({ from: 'p-b', to: 'p-a', text: '被暂停的回复', stage: 'd11' });
  ok(r.data.message.status === 'paused_by_limit', 'B 的回复被熔断暂存 paused_by_limit');
  const wPaused = await waitM8;
  ok(wPaused.data.paused_by_limit === true && wPaused.data.replied === false && wPaused.data.timed_out === false, 'waiter 立即收到 paused_by_limit（不等超时）');
  ok(Date.now() - t0 < 1500, '暂停通知耗时很短');
  await api('POST', '/v1/breaker/resume', { target: 'all' });

  /* ============ H. 桌面主路径（mock）：空闲 session-send / S2 噪声日志 / 忙态 fallback / D1 续写不误投 / D9 shutdown ============ */
  console.log('\n[H] 桌面主路径（mock）');
  await register('d-idle', 'grok-desktop', { desktop_session_id: 'desk-idle' });
  r = await send({ from: 'm-send', to: 'd-idle', text: '空闲桌面会话', stage: 'desk' });
  const didleMsg = r.data.message_id;
  mm = await waitUntil(async () => { const s = await msgStatus(didleMsg); return s.status === 'delivered' ? s : null; }, 3000, 'd-idle 唤醒投递');
  ok(mm.delivered_via === 'grok-session-send', '空闲桌面会话走 --session-send 投递');
  ok(mockCallsWith('--session-send', 'desk-idle').length === 1, 'mock 收到 --session-send desk-idle');
  const lastCard = mockCallsWith('--session-send', 'desk-idle')[0].argv[3];
  ok(typeof lastCard === 'string' && lastCard.includes(`[grok-chat-bridge msg=${didleMsg}]`), '--prompt 传入卡片正文');
  await hook('turn-end', { sessionId: 'd-idle' });

  // S2：桌面输出混入日志仍能识别 JSON
  flag('mode_desktop_noisy', true);
  await register('d-noisy', 'grok-desktop', { desktop_session_id: 'desk-noisy' });
  r = await send({ from: 'm-send', to: 'd-noisy', text: '噪声日志输出', stage: 'desk' });
  mm = await waitUntil(async () => { const s = await msgStatus(r.data.message_id); return s.status === 'delivered' ? s : null; }, 3000, 'd-noisy 唤醒投递');
  ok(mm.delivered_via === 'grok-session-send' && mm.attempts === 0, 'S2 容忍 stdout 前置日志，解析到 JSON 一次成功');
  flag('mode_desktop_noisy', false);
  await hook('turn-end', { sessionId: 'd-noisy' });

  // 忙态 fallback（hook 未认领，桌面 busy）
  await register('d-busy', 'grok-desktop', { desktop_session_id: 'desk-busy' });
  await hook('user-prompt', { sessionId: 'd-busy', prompt: '用户：忙', promptId: 'p-db', cwd: TMP });
  r = await send({ from: 'm-send', to: 'd-busy', text: '忙态 fallback 测试', stage: 'desk' });
  const dbusyMsg = r.data.message_id;
  mm = await waitUntil(async () => { const s = await msgStatus(dbusyMsg); return s.status === 'delivered' ? s : null; }, 3000, 'd-busy fallback 投递');
  ok(mm.delivered_via === 'grok-session-send' && mm.claimed_by === 'fallback', '忙态超时未被 Stop 认领 → fallback --session-send 投递');
  ok(mockCallsWith('--session-send', 'desk-busy').length === 1, '只发了一次 --session-send');
  const stBusy = await activeState('d-busy');
  ok(stBusy && stBusy.busy_prompt_id === 'p-db', 'setBusy 不覆盖已有的 busy_prompt_id');
  await hook('turn-end', { sessionId: 'd-busy' });

  // D1：awaiting_continuation 期间（续写可能 >45s）fallback 定时器不得插入第二个提示
  await register('d-cont', 'grok-desktop', { desktop_session_id: 'desk-cont' });
  await hook('user-prompt', { sessionId: 'd-cont', prompt: '用户：长任务', promptId: 'p-dc', cwd: TMP });
  r = await send({ from: 'm-send', to: 'd-cont', text: '续写前第一条', stage: 'desk' });
  const dc1 = r.data.message_id;
  r = await send({ from: 'm-send', to: 'd-cont', text: '续写中第二条', stage: 'desk' });
  const dc2 = r.data.message_id;
  r = await hook('stop', { sessionId: 'd-cont', reason: 'end_turn', promptId: 'p-dc' });
  ok(r.data.decision === 'block' && r.data.reason.includes(`msg=${dc1}`), 'd-cont Stop block 第 1 条');
  await waitUntil(async () => (await msgStatus(dc1)).status === 'delivered', 1500, 'd-cont commit');
  ok(mockCallsWith('--session-send', 'desk-cont').length === 0, 'Stop Hook 认领后不再走 --session-send');
  await sleep(cfgObj.busyFallbackMs * 3 + 250); // 远超 fallback 时间与旧的 45s 墙钟思路不靠墙钟
  ok((await msgStatus(dc2)).status === 'queued', 'awaiting_continuation 期间 fallback 定时器没有误投第 2 条');
  ok(mockCallsWith('--session-send', 'desk-cont').length === 0, '续写等待期间没有额外的 --session-send');
  const stCont = await activeState('d-cont');
  ok(stCont && stCont.awaiting_continuation === true && stCont.busy === true, 'awaiting_continuation 仍在（未被任何墙钟清掉）');
  // 续写结束的 Stop 到来 → 认领第 2 条
  r = await hook('stop', { sessionId: 'd-cont', reason: 'end_turn', promptId: 'p-dc' });
  ok(r.data.decision === 'block' && r.data.reason.includes(`msg=${dc2}`), '续写结束后的 Stop 认领第 2 条');
  await waitUntil(async () => (await msgStatus(dc2)).status === 'delivered', 1500, 'd-cont commit 2');
  r = await hook('stop', { sessionId: 'd-cont', reason: 'end_turn', promptId: 'p-dc' });
  ok(Object.keys(r.data || {}).length === 0, '无消息后 Stop 放行');

  // D9：非 end_turn（shutdown）的 Stop 也清 awaiting_continuation
  await register('d-shut', 'grok-desktop', { desktop_session_id: 'desk-shut' });
  await hook('user-prompt', { sessionId: 'd-shut', prompt: '用户：shutdown 测试', promptId: 'p-ds', cwd: TMP });
  r = await send({ from: 'm-send', to: 'd-shut', text: 'shutdown 前一条', stage: 'desk' });
  const ds1 = r.data.message_id;
  r = await hook('stop', { sessionId: 'd-shut', reason: 'end_turn', promptId: 'p-ds' });
  ok(r.data.decision === 'block', 'd-shut block 成功');
  await waitUntil(async () => (await msgStatus(ds1)).status === 'delivered', 1500, 'd-shut commit');
  ok((await activeState('d-shut')).awaiting_continuation === true, 'block 后 awaiting=true');
  r = await hook('stop', { sessionId: 'd-shut', reason: 'shutdown' });
  ok(Object.keys(r.data || {}).length === 0, 'shutdown Stop 不 block');
  const stShut = await activeState('d-shut');
  ok(!stShut, 'D9 shutdown Stop 清掉了 busy/awaiting_continuation');

  /* ============ I. D6 CLI 唤醒严格校验 sessionId ============ */
  console.log('\n[I] D6 CLI sessionId 严格校验');
  flag('mode_cli_mismatch', true);
  await register('c-mismatch', 'grok-cli');
  r = await send({ from: 'm-send', to: 'c-mismatch', text: '发给错误 sessionId 的测试', stage: 'd6' });
  const cmMsg = r.data.message_id;
  await waitUntil(async () => { const s = await msgStatus(cmMsg); return s.status === 'failed' ? s : null; }, 8000, 'c-mismatch 多次失败后 failed');
  mm = await msgStatus(cmMsg);
  ok(mm.status === 'failed' && mm.attempts === 3, 'sessionId 不匹配不计成功，重试 3 次后 failed');
  ok(String(mm.last_error || '').includes('sessionId=') && String(mm.last_error || '').includes('expect=c-mismatch'), 'last_error 记录不匹配的 sessionId 与期望值');
  flag('mode_cli_mismatch', false);
  const stMis = await activeState('c-mismatch');
  ok(!stMis, '失败后会话 busy/wake_in_flight 已清理');

  /* ============ J. D2 孙进程占住 stdio 管道：exit+兜底收尾，不等 close ============ */
  console.log('\n[J] D2 exit+兜底收尾');
  flag('mode_grandchild', true);
  await register('c-gc', 'grok-cli');
  r = await send({ from: 'm-send', to: 'c-gc', text: '孙进程占管道测试', stage: 'd2' });
  const gcMsg = r.data.message_id;
  const tStart = Date.now();
  // 首轮 wake 很快 exit（~30ms），但孙进程占着管道约 1.8s；必须在 ~0.5s 内被判定失败并 requeue
  mm = await waitUntil(async () => { const s = await msgStatus(gcMsg); return (s.attempts >= 1 || s.status === 'failed') ? s : null; }, 1400, 'c-gc 快速 requeue');
  ok(mm.attempts >= 1 && Date.now() - tStart < 1500, '不依赖 close 事件，exit + 400ms 兜底即完成收尾并 requeue');
  flag('mode_grandchild', false);
  await waitUntil(async () => { const s = await msgStatus(gcMsg); return s.status === 'delivered' ? s : null; }, 8000, 'c-gc 恢复正常后投递');
  ok((await msgStatus(gcMsg)).status === 'delivered', '去掉故障模式后正常投递成功');

  /* ============ K. D7 桌面映射补全后 grok-cli 自动升级为桌面会话 ============ */
  console.log('\n[K] D7 升级为桌面会话');
  await register('up-1', 'grok-cli');
  let listUp = await api('GET', '/v1/sessions?all=true');
  ok(listUp.data.sessions.find((s) => s.session_id === 'up-1').client === 'grok-cli', '登记时尚未映射桌面 → grok-cli');
  fs.mkdirSync(path.join(GROK_HOME, 'sessions', 'UP1', 'up-1'), { recursive: true });
  fs.writeFileSync(path.join(GROK_HOME, 'sessions', 'UP1', 'up-1', 'summary.json'), JSON.stringify({ info: { id: 'up-1', cwd: TMP }, generated_title: 'Upgrade Session', updated_at: new Date().toISOString() }));
  writeDesktopIndex([{ id: 'desk-up-1', title: '【up-alias】Upgrade Session', agentSessionId: 'up-1', projectId: 'p1', updatedAt: new Date().toISOString(), archived: false }]);
  listUp = await api('GET', '/v1/sessions?all=true');
  const upS = listUp.data.sessions.find((s) => s.session_id === 'up-1');
  ok(upS && upS.client === 'grok-desktop' && upS.desktop_session_id === 'desk-up-1', '扫盘补全映射后自动升级为 grok-desktop');
  ok(upS.aliases.includes('up-alias'), '标题【up-alias】自动绑定永久别名');
  r = await send({ from: 'm-send', to: 'up-1', text: '升级后应走桌面通道', stage: 'd7' });
  const upMsg = r.data.message_id;
  mm = await waitUntil(async () => { const s = await msgStatus(upMsg); return s.status === 'delivered' ? s : null; }, 3000, 'up-1 投递');
  ok(mm.delivered_via === 'grok-session-send' && mockCallsWith('--session-send', 'desk-up-1').length === 1, '升级后走 --session-send（桌面 UI 可见）');
  await hook('turn-end', { sessionId: 'up-1' });
  writeDesktopIndex([]);

  /* ============ L. S8 已归档桌面会话不导入/不唤醒 + N4 不被 register/session-start 反归档 ============ */
  console.log('\n[L] S8 归档会话跳过 + N4 归档态不被隐式反转');
  writeDesktopIndex([{ id: 'desk-arch', title: '【arch-alias】已归档', agentSessionId: 'arch-1', projectId: 'p1', updatedAt: new Date().toISOString(), archived: true }]);
  let listArch = await api('GET', '/v1/sessions?all=true');
  ok(!listArch.data.sessions.some((s) => s.session_id === 'arch-1' || s.aliases.includes('arch-alias')), '归档会话不出现在列表与别名中');
  r = await send({ from: 'm-send', to: 'arch-alias', text: '不应送达归档会话' });
  ok(r.status === 404 && r.data.error === 'not_found', '归档别名不可解析（404 not_found）');
  // 隐式操作不应把归档会话翻成 active
  await hook('session-start', { sessionId: 'arch-1', cwd: TMP, source: 'load' });
  await api('POST', '/v1/sessions/register', { session_id: 'arch-1', client: 'grok', status: 'active', cwd: TMP });
  listArch = await api('GET', '/v1/sessions?all=true');
  ok(!listArch.data.sessions.some((s) => s.session_id === 'arch-1' && s.archived !== true), 'register / session-start 不会把归档会话反归档成 active');
  // 显式 claim-alias(status:active) 才是用户放行：revived，之后扫描不再反复归档
  r = await api('POST', '/v1/sessions/claim-alias', { session_id: 'arch-1', client: 'grok', alias: 'arch-rev', status: 'active' });
  ok(r.status === 200 && r.data.session.archived === false && r.data.session.status === 'active', '显式 claim-alias active 才取回归档会话');
  listArch = await api('GET', '/v1/sessions?all=true');
  ok(listArch.data.sessions.some((s) => s.session_id === 'arch-1' && s.status === 'active'), '显式取回后列表可见（revived 不再被扫描归档）');
  writeDesktopIndex([]);

  /* ============ M. S6 幂等键 ============ */
  console.log('\n[M] S6 幂等键');
  await register('idem-target', 'other');
  r = await api('POST', '/v1/send', { from: 'm-send', to: 'idem-target', text: '幂等发送', stage: 's6', idempotency_key: 'idem-key-001' });
  const idemId = r.data.message_id;
  ok(r.status === 200 && r.data.duplicate !== true, '首次发送成功');
  r = await api('POST', '/v1/send', { from: 'm-send', to: 'idem-target', text: '幂等发送', stage: 's6', idempotency_key: 'idem-key-001' });
  ok(r.status === 200 && r.data.duplicate === true && r.data.message_id === idemId, '相同幂等键返回同一消息（duplicate=true）');
  ok(readMessagesFile().filter((m) => m.text === '幂等发送').length === 1, '磁盘上只入队了一条');
  // N3：幂等键按发送方隔离，另一个 sender 用同一个原始 key 不应命中别人的记录
  await register('idem-sender2', 'other');
  await register('idem-target2', 'other');
  r = await api('POST', '/v1/send', { from: 'idem-sender2', to: 'idem-target2', text: '另一发送方的幂等发送', stage: 's6', idempotency_key: 'idem-key-001' });
  ok(r.status === 200 && r.data.duplicate !== true && r.data.message_id !== idemId, 'N3 同一幂等键不同发送方互不影响');
  ok(r.data.message.from === 'idem-sender2' && r.data.message.to === 'idem-target2', 'N3 新消息归属正确（不会拿到别人的 message）');

  /* ============ N. D10 dataDir 单实例锁 ============ */
  console.log('\n[N] D10 单实例锁');
  const second = spawn(NODE_BIN, [path.join(ROOT, 'daemon', 'server.js')], {
    cwd: ROOT,
    env: Object.assign({}, process.env, { BRIDGE_CONFIG: CFG_PATH, BRIDGE_PORT: String(PORT + 1) }),
    stdio: 'ignore',
    windowsHide: true
  });
  const secondExit = await new Promise((resolve) => {
    const t = setTimeout(() => resolve('timeout'), 4000);
    second.on('exit', (code) => { clearTimeout(t); resolve(code); });
  });
  ok(secondExit === 3, '同 dataDir 第二实例因锁被拒（exit 3）');
  rt = JSON.parse(fs.readFileSync(cfg.runtimePath, 'utf8'));
  ok(rt.port === PORT, '原实例 runtime 未被覆盖');

  /* ============ O. D5 关机时先杀唤醒子进程等退出再回收 + 重启恢复 ============ */
  console.log('\n[O] D5 关机回收与重启恢复');
  await register('c-hang', 'grok-cli');
  flag('mode_hang', true);
  r = await send({ from: 'm-send', to: 'c-hang', text: '关机回收测试', stage: 'd5' });
  const hangMsg = r.data.message_id;
  await waitUntil(async () => { const s = await msgStatus(hangMsg); return s.status === 'claimed' ? s : null; }, 1500, 'c-hang 进入 claimed');
  ok((await activeState('c-hang')).wake_in_flight === true, '唤醒子进程运行中');
  await stopDaemon();
  const afterStop = readMessagesFile().find((m) => m.id === hangMsg);
  ok(afterStop && afterStop.status === 'queued' && afterStop.attempts === 0, '关机先杀子进程等退出，再回收为 queued（不计 attempts）');
  rt = null;
  flag('mode_hang', false);
  await startDaemon();
  mm = await waitUntil(async () => { const s = await msgStatus(hangMsg); return s.status === 'delivered' ? s : null; }, 6000, '重启后恢复投递');
  ok(mm.status === 'delivered' && mm.attempts === 0, '重启后同一消息被投递且 attempts 仍为 0');
  ok(fs.existsSync(path.join(DATA, 'messages.json')), '消息落盘仍在');

  /* ============ P. N1 awaiting 长周期看门狗（核对活动证据，不凭墙钟清） ============ */
  console.log('\n[P] N1 awaiting 看门狗');
  const WD_DATA = path.join(TMP, 'data-wd');
  const WD_PORT = PORT + 2;
  const WD_CFG_PATH = path.join(TMP, 'config.wd.json');
  const wdCfg = Object.assign({}, cfgObj, { port: WD_PORT, dataDir: WD_DATA, awaitingWatchdogMs: 700 });
  fs.writeFileSync(WD_CFG_PATH, JSON.stringify(wdCfg, null, 2));
  const wdDaemon = spawn(NODE_BIN, [path.join(ROOT, 'daemon', 'server.js')], {
    cwd: ROOT,
    env: Object.assign({}, process.env, { BRIDGE_CONFIG: WD_CFG_PATH }),
    stdio: 'ignore',
    windowsHide: true
  });
  let wdRt = null;
  {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      await sleep(100);
      try {
        const h = await httpJson(WD_PORT, 'GET', '/v1/health', { timeoutMs: 700 });
        if (h.status === 200 && h.data && h.data.ok) { wdRt = JSON.parse(fs.readFileSync(path.join(WD_DATA, 'daemon.json'), 'utf8')); break; }
      } catch (e) { /* retry */ }
    }
    if (!wdRt) throw new Error('wd daemon failed to start');
  }
  const wdApi = (method, p, body, timeoutMs) => httpJson(WD_PORT, method, p, { token: wdRt.token, body, timeoutMs: timeoutMs || 15000 });
  const wdHook = (ep, body) => wdApi('POST', `/v1/hook/${HOOK_TOKEN}/${ep}`, body);
  const wdMsg = async (id) => { const x = await wdApi('GET', `/v1/messages/${id}`); return x.data && x.data.message; };
  const wdSend = (body) => wdApi('POST', '/v1/send', Object.assign({ from_client: 'other' }, body));

  // 桌面会话：会话目录 mtime 持续刷新 → 看门狗只续期，不投递
  await wdApi('POST', '/v1/sessions/register', { session_id: 'd-wd1', client: 'grok-desktop', desktop_session_id: 'desk-wd1', status: 'active', cwd: TMP });
  await wdHook('user-prompt', { sessionId: 'd-wd1', prompt: '用户：长任务', promptId: 'p-wd1', cwd: TMP });
  r = await wdSend({ from: 'm-send', to: 'd-wd1', text: 'wd 第一条', stage: 'wd' });
  const wd1 = r.data.message_id;
  r = await wdSend({ from: 'm-send', to: 'd-wd1', text: 'wd 第二条', stage: 'wd' });
  const wd2 = r.data.message_id;
  r = await wdHook('stop', { sessionId: 'd-wd1', reason: 'end_turn', promptId: 'p-wd1' });
  ok(r.data.decision === 'block', 'wd: Stop block 第一条');
  await waitUntil(async () => (await wdMsg(wd1)).status === 'delivered', 1500, 'wd commit');
  const wdSessDir = path.join(GROK_HOME, 'sessions', 'WD', 'd-wd1');
  fs.mkdirSync(wdSessDir, { recursive: true });
  const wdHist = path.join(wdSessDir, 'chat_history.jsonl');
  const touchHist = () => { try { const t = new Date(); fs.writeFileSync(wdHist, JSON.stringify({ type: 'user', content: 'still working', at: t.toISOString() }) + '\n'); fs.utimesSync(wdHist, t, t); } catch (e) { /* ignore */ } };
  const wdCallsBefore = mockCallsWith('--session-send', 'desk-wd1').length;
  const untilKeep = Date.now() + 1800;
  while (Date.now() < untilKeep) { touchHist(); await sleep(180); }
  ok((await wdMsg(wd2)).status === 'queued', 'N1: 会话目录持续有活动时看门狗不投递（awaiting 保持）');
  ok(mockCallsWith('--session-send', 'desk-wd1').length === wdCallsBefore, 'N1: 活动期间没有 --session-send');
  const wd2m = await waitUntil(async () => { const s = await wdMsg(wd2); return (s.status === 'delivered' && s.claimed_by === 'watchdog') ? s : null; }, 3000, 'wd 看门狗安全排队投递');
  ok(wd2m.delivered_via === 'grok-session-send' && wd2m.claimed_by === 'watchdog', 'N1: 活动静默超窗后桌面会话经 watchdog 的 --session-send 安全排队投递');
  const wdActive = (await wdApi('GET', '/v1/debug/state')).data.active_states.find((x) => x.session_id === 'd-wd1');
  ok(wdActive && wdActive.awaiting_continuation === true, 'N1: 桌面路径没有凭墙钟清 awaiting（留给 Hook 收尾）');
  await wdHook('turn-end', { sessionId: 'd-wd1' });

  // CLI 会话（交互式，非 daemon 拉起）：owner=hook，静默超窗也不清 awaiting、不并开第二个 grok -p -r
  await wdApi('POST', '/v1/sessions/register', { session_id: 'c-int', client: 'grok-cli', status: 'active', cwd: TMP });
  await wdHook('user-prompt', { sessionId: 'c-int', prompt: '用户：交互 CLI', promptId: 'p-ci', cwd: TMP });
  r = await wdSend({ from: 'm-send', to: 'c-int', text: '交互第一条', stage: 'wd' });
  const ci1 = r.data.message_id;
  r = await wdHook('stop', { sessionId: 'c-int', reason: 'end_turn', promptId: 'p-ci' });
  ok(r.data.decision === 'block', 'c-int Stop block 第一条');
  await waitUntil(async () => (await wdMsg(ci1)).status === 'delivered', 1500, 'c-int commit');
  r = await wdSend({ from: 'm-send', to: 'c-int', text: '交互第二条', stage: 'wd' });
  const ci2 = r.data.message_id;
  await sleep(1800);
  ok((await wdMsg(ci2)).status === 'queued', 'N1: 交互式 CLI 静默超窗也不清 awaiting（防并开第二个进程）');
  ok(mockCallsWith('-r', 'c-int').length === 0, 'N1: 交互式 CLI 未被看门狗另起 grok -p -r');
  const ciState = (await wdApi('GET', '/v1/debug/state')).data.active_states.find((x) => x.session_id === 'c-int');
  ok(ciState && ciState.awaiting_continuation === true, 'N1: 交互式 CLI awaiting 仍保持');
  r = await wdHook('stop', { sessionId: 'c-int', reason: 'end_turn', promptId: 'p-ci' });
  ok(r.data.decision === 'block' && r.data.reason.includes(ci2), '交互式 CLI 下一个 Stop 正常认领第 2 条');
  await waitUntil(async () => (await wdMsg(ci2)).status === 'delivered', 1500, 'c-int commit2');
  await wdHook('stop', { sessionId: 'c-int', reason: 'end_turn', promptId: 'p-ci' });

  // CLI 会话（daemon 自己拉起的唤醒，owner=wake）：唤醒子进程挂起被杀且 awaiting 未清 → 看门狗核对后清 awaiting 并重新唤醒
  await wdApi('POST', '/v1/sessions/register', { session_id: 'c-wd', client: 'grok-cli', status: 'active', cwd: TMP });
  flag('mode_hang', true);
  r = await wdSend({ from: 'm-send', to: 'c-wd', text: 'cwd 第一条(挂起唤醒)', stage: 'wd' });
  const cw1 = r.data.message_id;
  await waitUntil(async () => (await wdMsg(cw1)).status === 'claimed', 1500, 'c-wd claimed');
  await wdHook('user-prompt', { sessionId: 'c-wd', prompt: '用户：CLI 长任务', promptId: 'p-cwd', cwd: TMP });
  r = await wdSend({ from: 'm-send', to: 'c-wd', text: 'cwd 第二条', stage: 'wd' });
  const cw2 = r.data.message_id;
  r = await wdHook('stop', { sessionId: 'c-wd', reason: 'end_turn', promptId: 'p-cwd' });
  ok(r.data.decision === 'block', 'cwd: Stop block 第二条（在唤醒子进程存活期间 → owner=wake）');
  await waitUntil(async () => (await wdMsg(cw2)).status === 'delivered', 1500, 'cwd commit2');
  // 关闭挂起模式：首次挂起唤醒约 5s 后被 kill → finishWake 失败保留 awaiting → 看门狗 owner=wake 核对后清 awaiting 并重新唤醒
  flag('mode_hang', false);
  const cw1m = await waitUntil(async () => { const s = await wdMsg(cw1); return s.status === 'delivered' ? s : null; }, 14000, 'cwd 看门狗后恢复唤醒投递');
  ok(cw1m.delivered_via === 'grok-cli', 'N1: daemon 拉起的 CLI 唤醒失效后，看门狗核对无活动 → 清 awaiting 并重新唤醒成功');

  try { await wdApi('POST', '/v1/admin/shutdown', {}, 3000); } catch (e) { /* ignore */ }
  await waitUntil(async () => { try { await httpJson(WD_PORT, 'GET', '/v1/health', { timeoutMs: 400 }); return false; } catch (e) { return true; } }, 5000, 'wd daemon shutdown');
  if (wdDaemon.exitCode === null) { try { wdDaemon.kill(); } catch (e) { /* ignore */ } }

  /* ============ Q. 高危 #2：桌面 session-send 返回 queued → queued_in_app → UserPromptSubmit 确认 ============ */
  console.log('\n[Q] 高危 #2 queued_in_app 状态机');
  await register('d-qa', 'grok-desktop', { desktop_session_id: 'desk-qa' });
  await hook('user-prompt', { sessionId: 'd-qa', prompt: '用户：长任务', promptId: 'p-qa', cwd: TMP });
  flag('mode_desktop_queued', true);
  r = await send({ from: 'm-send', to: 'd-qa', text: 'queued-app 第一条', stage: 'qa' });
  const qa1 = r.data.message_id;
  r = await send({ from: 'm-send', to: 'd-qa', text: 'queued-app 第二条', stage: 'qa' });
  const qa2 = r.data.message_id;
  mm = await waitUntil(async () => { const s = await msgStatus(qa1); return s.status === 'queued_in_app' ? s : null; }, 3000, 'qa1 queued_in_app');
  ok(mm.queue_item_id === 'q-mock-1' && !mm.delivered_at && !mm.read_at, 'status=queued 时不落 delivered，记录 queueItemId');
  ok(mm.transitions.map((t) => t.status).join('>') === 'queued>claimed>queued_in_app', '迁移 queued>claimed>queued_in_app');
  ok((await msgStatus(qa2)).status === 'queued', '后续消息仍在 daemon 队列里等待（保持 FIFO）');
  r = await hook('stop', { sessionId: 'd-qa', reason: 'end_turn', promptId: 'p-qa' });
  ok(r.data && Object.keys(r.data).length === 0, 'queued_in_app 期间 Stop 正常放行（不 block、不插队）');
  ok((await msgStatus(qa2)).status === 'queued', 'Stop 放行后 qa2 仍排队，未被注入');
  r = await hook('user-prompt', { sessionId: 'd-qa', prompt: `[grok-chat-bridge msg=${qa1}] from=test stage=qa`, promptId: 'p-qa2', cwd: TMP });
  mm = await msgStatus(qa1);
  ok(mm.status === 'delivered' && mm.delivered_via === 'grok-session-send', 'UserPromptSubmit 卡片回调确认 delivered');
  ok(mm.transitions[mm.transitions.length - 1].confirmed_by === 'user-prompt', 'transitions 记录 confirmed_by=user-prompt');
  r = await hook('stop', { sessionId: 'd-qa', reason: 'end_turn', promptId: 'p-qa2' });
  ok(r.data.decision === 'block' && r.data.reason.includes(`msg=${qa2}`), '确认后 Stop 才认领下一条 qa2（FIFO 恢复）');
  await waitUntil(async () => (await msgStatus(qa2)).status === 'delivered', 1500, 'qa2 commit');
  await hook('stop', { sessionId: 'd-qa', reason: 'end_turn', promptId: 'p-qa2' });
  flag('mode_desktop_queued', false);
  // 租约到期未确认 → 按租约重投
  await register('d-qa2', 'grok-desktop', { desktop_session_id: 'desk-qa2' });
  await hook('user-prompt', { sessionId: 'd-qa2', prompt: '用户：租约测试', promptId: 'p-qb', cwd: TMP });
  flag('mode_desktop_queued', true);
  r = await send({ from: 'm-send', to: 'd-qa2', text: '租约超时消息', stage: 'qa' });
  const qb1 = r.data.message_id;
  mm = await waitUntil(async () => { const s = await msgStatus(qb1); return s.status === 'queued_in_app' ? s : null; }, 3000, 'qb1 queued_in_app');
  ok(mm.attempts === 0, 'qb1 进入 queued_in_app');
  flag('mode_desktop_queued', false);
  mm = await waitUntil(async () => { const s = await msgStatus(qb1); return s.status === 'delivered' ? s : null; }, 5000, 'qb1 租约到期重投送达');
  ok(mm.attempts >= 1 && mm.delivered_via === 'grok-session-send', '租约到期按租约重投并最终 delivered（attempts>=1）');
  await hook('turn-end', { sessionId: 'd-qa2' });

  /* ============ R. 高危 #1：交互式 CLI 超过 staleBusyMs 不凭墙钟清 busy / 不另起进程 ============ */
  console.log('\n[R] 高危 #1 CLI staleBusy 活动证据');
  await register('c-long', 'grok-cli');
  await hook('user-prompt', { sessionId: 'c-long', prompt: '用户：长构建', promptId: 'p-long', cwd: TMP });
  r = await send({ from: 'm-send', to: 'c-long', text: '长 turn 期间排队', stage: 'stale' });
  const cl1 = r.data.message_id;
  await sleep(cfgObj.staleBusyMs * 3 + 300);
  const stLong = await activeState('c-long');
  ok(stLong && stLong.busy === true && stLong.busy_prompt_id === 'p-long', '交互式 CLI 超过 staleBusyMs 不被墙钟清 busy');
  ok((await msgStatus(cl1)).status === 'queued', '排队消息保持 queued，未误投');
  ok(mockCallsWith('-r', 'c-long').length === 0, '没有另起第二个 grok -p -r');
  r = await hook('stop', { sessionId: 'c-long', reason: 'end_turn', promptId: 'p-long' });
  ok(r.data.decision === 'block' && r.data.reason.includes(`msg=${cl1}`), '原 turn 结束后 Stop 正常认领');
  await waitUntil(async () => (await msgStatus(cl1)).status === 'delivered', 1500, 'c-long commit');
  await hook('stop', { sessionId: 'c-long', reason: 'end_turn', promptId: 'p-long' });

  /* ============ S. 实用项 #3 / #5 / #7 / #8 ============ */
  console.log('\n[S] 实用项 #3/#5/#7/#8');
  // #7 unread_count 消费前统计
  await register('inb-x', 'other');
  await send({ from: 'm-send', to: 'inb-x', text: 'inbox 1', stage: 's' });
  await send({ from: 'm-send', to: 'inb-x', text: 'inbox 2', stage: 's' });
  r = await api('GET', '/v1/inbox?session_id=inb-x');
  ok(r.data.messages.length === 2 && r.data.unread_count === 2, '#7 bridge_inbox 消费前统计 unread_count=2');
  r = await api('GET', '/v1/inbox?session_id=inb-x');
  ok(r.data.unread_count === 0, '#7 再次取信 unread_count=0');
  // #3 显式 reply_to 优先 + 校验
  await register('rt-a', 'other');
  await register('rt-b', 'other');
  r = await send({ from: 'rt-a', to: 'rt-b', text: 'rt-old', stage: 's' });
  const rtOld = r.data.message_id;
  await api('GET', '/v1/inbox?session_id=rt-b&unread_only=true');
  r = await send({ from: 'rt-a', to: 'rt-b', text: 'rt-new', stage: 's' });
  const rtNew = r.data.message_id;
  await api('GET', '/v1/inbox?session_id=rt-b&unread_only=true');
  r = await send({ from: 'rt-b', to: 'rt-a', text: '显式回复旧消息', stage: 's', reply_to: rtOld });
  ok(r.status === 200 && r.data.message.reply_to === rtOld, '#3 显式 reply_to 优先于自动启发式');
  const ownMsgId = r.data.message_id; // 这条是 rt-b 自己发的，不能当 rt-b 回复时的 reply_to
  r = await send({ from: 'rt-b', to: 'rt-a', text: '错误 reply_to', stage: 's', reply_to: ownMsgId });
  ok(r.status === 400 && r.data.error === 'invalid_reply_to', '#3 reply_to 指向非对方来信时被拒绝');
  r = await send({ from: 'rt-b', to: 'rt-a', text: '不存在的 reply_to', stage: 's', reply_to: 'm_not_exist' });
  ok(r.status === 400 && r.data.error === 'invalid_reply_to', '#3 不存在的 reply_to 被拒绝');
  // #5 MCP bridge_send 带 cwd：相对 files 按调用方 cwd 解析
  const CWD_WS = path.join(TMP, 'cwd-ws');
  fs.mkdirSync(path.join(CWD_WS, 'handoff'), { recursive: true });
  fs.writeFileSync(path.join(CWD_WS, 'handoff', 'note.md'), '# note\n');
  await register('cwd-target', 'other');
  const { McpClient } = require('./mcp-client');
  const mc = new McpClient({ env: { BRIDGE_CONFIG: CFG_PATH, BRIDGE_SESSION_ID: 'mcp-cwd-sender', BRIDGE_CLIENT: 'other' }, cwd: CWD_WS, nodeBin: NODE_BIN });
  const initMc = await mc.initialize();
  ok(!!(initMc && initMc.serverInfo), '#5 MCP initialize');
  const tl = await mc.request('tools/list', {});
  const bsTool = (tl.result && tl.result.tools || []).find((t) => t.name === 'bridge_send');
  ok(bsTool && bsTool.inputSchema.properties.reply_to && bsTool.inputSchema.properties.reply_to.type === 'string', '#3/#5 MCP bridge_send schema 含 reply_to');
  const mcpSendRes = await mc.tool('bridge_send', { to: 'cwd-target', text: '相对路径测试', stage: 's', files: ['handoff/note.md'] });
  ok(mcpSendRes.ok === true, '#5 bridge_send 经 MCP 成功');
  ok(mcpSendRes.message.files.length === 1 && mcpSendRes.message.files[0].exists === true && mcpSendRes.message.files[0].path === path.join(CWD_WS, 'handoff', 'note.md'), '#5 相对 files 按调用方 cwd 解析（不依赖 register 先完成）');
  mc.close();
  // #8 已 failed 的 reply 立即返回
  await register('rf-a', 'grok-cli');
  await register('rf-b', 'other');
  r = await send({ from: 'rf-a', from_client: 'grok', to: 'rf-b', text: '问 rf-b', stage: 's' });
  const rfQ = r.data.message_id;
  await api('GET', '/v1/inbox?session_id=rf-b&unread_only=true');
  flag('mode_cli_mismatch', true);
  r = await send({ from: 'rf-b', to: 'rf-a', text: '失败的回复', stage: 's', reply_to: rfQ });
  const rfReply = r.data.message_id;
  await waitUntil(async () => { const s = await msgStatus(rfReply); return s.status === 'failed' ? s : null; }, 9000, 'rf 回复 failed');
  flag('mode_cli_mismatch', false);
  const t8 = Date.now();
  r = await api('POST', '/v1/wait-reply', { msg_id: rfQ, timeout_s: 5 });
  ok(r.data.delivery_status === 'failed' && r.data.replied === false && r.data.timed_out === false, '#8 wait_reply 遇到已 failed 的 reply 立即返回 failed');
  ok(Date.now() - t8 < 800, '#8 没有等满超时');

  /* ============ AD. 批量 bridge_inbox 跨熔断上限不中途截断同一批消息 ============ */
  console.log('\n[AD] 批量 bridge_inbox 跨熔断上限不中途截断同一批消息');
  await register('batch-from', 'other');
  await register('batch-to', 'other');
  await api('POST', '/v1/breaker/resume', { target: 'all' });
  for (let i = 1; i <= 6; i++) {
    await send({ from: 'batch-from', to: 'batch-to', text: `batch pre ${i}`, stage: 'ad' });
    await api('GET', '/v1/inbox?session_id=batch-to&unread_only=true');
  }
  const batchIds = [];
  for (let i = 7; i <= 10; i++) {
    const br = await send({ from: 'batch-from', to: 'batch-to', text: `batch msg ${i}`, stage: 'ad' });
    assert.strictEqual(br.data.paused_by_limit, false, `AD batch msg ${i} 入队不应提前暂停`);
    batchIds.push(br.data.message_id);
  }
  const batchInbox = await api('GET', '/v1/inbox?session_id=batch-to&unread_only=true');
  ok(
    batchInbox.data.unread_count === 4 && batchInbox.data.messages.length === 4,
    `AD1 一次 bridge_inbox 收齐全部 4 条（含跨熔断线消息，unread=${batchInbox.data.unread_count} got=${batchInbox.data.messages.length}）`
  );
  const batchStates = [];
  for (const id of batchIds) batchStates.push(await msgStatus(id));
  ok(
    batchStates.every((m) => m.status === 'delivered' && m.delivered_via === 'mcp-inbox'),
    'AD2 同一批 4 条全部 delivered(mcp-inbox)，未被中途截断成 paused_by_limit'
  );
  dbg = await debugState();
  const pairBatch = dbg.pairs.find((p) => p.sessions.includes('batch-from') && p.sessions.includes('batch-to'));
  ok(pairBatch && pairBatch.paused === true && pairBatch.paused_by_limit === true, 'AD3 整批收完后会话对正确置为 paused');
  const b11 = await send({ from: 'batch-from', to: 'batch-to', text: 'batch msg 11', stage: 'ad' });
  ok(b11.data.paused_by_limit === true && b11.data.message.status === 'paused_by_limit', 'AD4 后续新发的第 11 条仍被熔断拦截');
  await api('POST', '/v1/breaker/resume', { target: 'all' });

  /* ============ AE. 归档首启 revived / 归档 Stop 竞态 / 单实例锁 fail-closed ============ */
  console.log('\n[AE] 归档首启 revived / 归档 Stop 竞态 / 单实例锁 fail-closed');
  // AE1: 全新 state.json 下，从未入库的归档桌面会话首次 UserPromptSubmit 置 revived，下次扫盘不再归档
  writeDesktopIndex([
    { id: 'desk-af-1', title: '【arch-fresh】全新归档1', agentSessionId: 'arch-fresh-1', projectId: 'p1', updatedAt: new Date().toISOString(), archived: true },
    { id: 'desk-af-2', title: '【arch-fresh2】全新归档2', agentSessionId: 'arch-fresh-2', projectId: 'p1', updatedAt: new Date().toISOString(), archived: true }
  ]);
  let afList = await api('GET', '/v1/sessions?all=true');
  const stBeforeAf = JSON.parse(fs.readFileSync(path.join(DATA, 'state.json'), 'utf8'));
  ok(
    !afList.data.sessions.some((s) => s.session_id === 'arch-fresh-1') && !stBeforeAf.sessions['arch-fresh-1'],
    'AE1a 全新 state.json 下未导入的归档会话不在列表与 state 中'
  );
  r = await hook('user-prompt', { sessionId: 'arch-fresh-1', prompt: '用户：恢复干活', promptId: 'p-af1', cwd: TMP });
  const stAfterAf1 = JSON.parse(fs.readFileSync(path.join(DATA, 'state.json'), 'utf8'));
  ok(
    r.status === 200 && stAfterAf1.sessions['arch-fresh-1'] && stAfterAf1.sessions['arch-fresh-1'].archived === false && stAfterAf1.sessions['arch-fresh-1'].revived === true,
    'AE1b 首次 UserPromptSubmit 取回归档会话并置 revived=true'
  );
  afList = await api('GET', '/v1/sessions?all=true'); // 触发磁盘复扫（索引仍 archived:true）
  ok(
    afList.data.sessions.some((s) => s.session_id === 'arch-fresh-1' && s.status === 'active' && s.archived === false),
    'AE1c 复扫后 arch-fresh-1 仍为 active 且未被重新归档'
  );
  r = await api('POST', '/v1/sessions/claim-alias', { session_id: 'arch-fresh-2', client: 'grok', alias: 'arch-fresh-alias', status: 'active' });
  ok(r.status === 200 && r.data.session.archived === false && r.data.session.status === 'active', 'AE1d claim-alias(active) 取回未导入归档会话 arch-fresh-2');
  afList = await api('GET', '/v1/sessions?all=true');
  const stAfterAf2 = JSON.parse(fs.readFileSync(path.join(DATA, 'state.json'), 'utf8'));
  ok(
    afList.data.sessions.some((s) => s.session_id === 'arch-fresh-2' && s.status === 'active' && s.archived === false) &&
    stAfterAf2.sessions['arch-fresh-2'] && stAfterAf2.sessions['arch-fresh-2'].revived === true,
    'AE1e 复扫后 arch-fresh-2 仍为 active 且 revived=true'
  );

  // AE2: 刚归档瞬间的 Stop Hook 竞态（Stop 先于 pump 到达）
  writeDesktopIndex([
    { id: 'desk-arch-race', title: '【arch-race】竞态测试', agentSessionId: 'arch-race', projectId: 'p1', updatedAt: new Date().toISOString(), archived: false }
  ]);
  await api('GET', '/v1/sessions?all=true');
  await hook('user-prompt', { sessionId: 'arch-race', prompt: '用户：忙', promptId: 'p-ar1', cwd: TMP });
  r = await send({ from: 'm-send', to: 'arch-race', text: '刚归档前的排队消息', stage: 'ae2' });
  const arMsgId = r.data.message_id;
  // 在桌面索引改为 archived=true 后，趁 pump 尚未运行直接发 Stop Hook
  writeDesktopIndex([
    { id: 'desk-arch-race', title: '【arch-race】竞态测试', agentSessionId: 'arch-race', projectId: 'p1', updatedAt: new Date().toISOString(), archived: true }
  ]);
  const arStop = await hook('stop', { sessionId: 'arch-race', promptId: 'p-ar1', reason: 'end_turn', cwd: TMP });
  ok(arStop.status === 200 && !arStop.data.decision, 'AE2a 刚归档会话的 Stop Hook 直接放行（无 block decision）');
  let arMsg = await msgStatus(arMsgId);
  ok(arMsg && arMsg.status !== 'delivered' && !arMsg.delivered_via, `AE2b 刚归档会话的消息未被 Stop Hook 投递 (status=${arMsg && arMsg.status})`);
  // 触发 pump 后按既有逻辑标为 failed(target_archived)
  await api('POST', '/v1/breaker/resume', { target: 'all' });
  arMsg = await msgStatus(arMsgId);
  ok(arMsg && arMsg.status === 'failed' && arMsg.last_error === 'target_archived', `AE2c pump 仍按 target_archived 处理失败 (status=${arMsg && arMsg.status} err=${arMsg && arMsg.last_error})`);
  writeDesktopIndex([]);

  // AE3: 单实例锁 fail-closed 单元测试 + 真实子进程非零退出验证
  const makeErr = (code, msg) => Object.assign(new Error(msg || code), { code });
  const lockPathDummy = path.join(TMP, 'dummy.lock');
  // 3a: 临时文件写失败 (ENOSPC) → fail-closed
  const resEnospc = lockUtil.acquireLock(lockPathDummy, '{}', {
    fsMod: { writeFileSync() { throw makeErr('ENOSPC', 'no space'); }, unlinkSync() {} }
  });
  ok(resEnospc.ok === false && /ENOSPC/.test(resEnospc.error || ''), 'AE3a writeFileSync ENOSPC 时 fail-closed');
  // 3b: linkSync 非白名单错误 (EACCES) → 不走 fallback 直接 fail-closed
  let fallbackCalled = false;
  const resEacces = lockUtil.acquireLock(lockPathDummy, '{}', {
    fsMod: {
      writeFileSync() {},
      linkSync() { throw makeErr('EACCES', 'permission denied'); },
      unlinkSync() {},
      openSync() { fallbackCalled = true; return 1; }
    }
  });
  ok(resEacces.ok === false && !fallbackCalled && /EACCES/.test(resEacces.error || ''), 'AE3b linkSync 非白名单 EACCES 不走 fallback 直接 fail-closed');
  // 3c: linkSync 白名单错误 (ENOSYS) → 走 fallback 并成功
  let fbOpened = false;
  const resEnosys = lockUtil.acquireLock(lockPathDummy, '{"pid":1}', {
    fsMod: {
      writeFileSync() {},
      linkSync() { throw makeErr('ENOSYS', 'not implemented'); },
      unlinkSync() {},
      openSync(p, mode) { fbOpened = mode === 'wx'; return 42; },
      writeSync() {},
      closeSync() {}
    }
  });
  ok(resEnosys.ok === true && resEnosys.fallback === true && fbOpened, 'AE3c linkSync 白名单 ENOSYS 走 openSync(wx) fallback 成功');
  // 3d: linkSync 白名单错误 (EXDEV) 且 fallback openSync 抛 EROFS → fail-closed
  const resExdev = lockUtil.acquireLock(lockPathDummy, '{}', {
    fsMod: {
      writeFileSync() {},
      linkSync() { throw makeErr('EXDEV', 'cross-device'); },
      unlinkSync() {},
      openSync() { throw makeErr('EROFS', 'read-only fs'); }
    }
  });
  ok(resExdev.ok === false && /EROFS/.test(resExdev.error || ''), 'AE3d fallback 建不了锁 (EROFS) 时 fail-closed');

  // 3e/3f: 真实子进程——预置非空目录占住 daemon.lock，daemon 启动必须 fail-closed 非零退出
  const LOCK_FAIL_TMP = path.join(TMP, 'lock-fail-test');
  const LOCK_FAIL_DATA = path.join(LOCK_FAIL_TMP, 'data');
  const LOCK_FAIL_DIR = path.join(LOCK_FAIL_DATA, 'daemon.lock');
  fs.mkdirSync(LOCK_FAIL_DIR, { recursive: true });
  fs.writeFileSync(path.join(LOCK_FAIL_DIR, 'blocker'), 'x');
  const LOCK_FAIL_CFG = path.join(LOCK_FAIL_TMP, 'config.lockfail.json');
  fs.writeFileSync(LOCK_FAIL_CFG, JSON.stringify(Object.assign({}, cfgObj, {
    port: 19500 + Math.floor(Math.random() * 200),
    dataDir: LOCK_FAIL_DATA
  }), null, 2));
  const lfProc = spawn(NODE_BIN, [path.join(ROOT, 'daemon', 'server.js')], {
    cwd: ROOT,
    env: Object.assign({}, process.env, { BRIDGE_CONFIG: LOCK_FAIL_CFG }),
    stdio: 'ignore',
    windowsHide: true
  });
  const lfExit = await new Promise((resolve) => {
    const t = setTimeout(() => { try { lfProc.kill(); } catch (e) { /* ignore */ } resolve('timeout'); }, 5000);
    lfProc.on('exit', (code) => { clearTimeout(t); resolve(code); });
  });
  ok(typeof lfExit === 'number' && lfExit !== 0 && !fs.existsSync(path.join(LOCK_FAIL_DATA, 'daemon.json')), `AE3e daemon.lock 被非空目录占住时子进程非零退出且未生成 runtime (exit=${lfExit})`);
  const lfLog = fs.existsSync(path.join(LOCK_FAIL_DATA, 'daemon.log')) ? fs.readFileSync(path.join(LOCK_FAIL_DATA, 'daemon.log'), 'utf8') : '';
  ok(/fail-closed|refusing to start/.test(lfLog), `AE3f daemon.log 记录 fail-closed / refusing to start`);

  await stopDaemon();

  /* ============ Z. 双层熔断：软冷却自动续发 + 累计硬刹车 ============ */
  console.log('\n[Z] 软冷却自动续发 + 累计硬刹车');
  const C_TMP = path.join(TMP, 'cooldown-test');
  const C_DATA = path.join(C_TMP, 'data');
  const C_GROK = path.join(C_TMP, 'grok-home');
  const C_DESK = path.join(C_TMP, 'desktop');
  for (const d of [C_DATA, path.join(C_GROK, 'sessions'), C_DESK]) fs.mkdirSync(d, { recursive: true });
  const C_PORT = 18600 + Math.floor(Math.random() * 300);
  const C_CFG = path.join(C_TMP, 'config.cooldown.json');
  fs.writeFileSync(C_CFG, JSON.stringify({
    port: C_PORT,
    dataDir: C_DATA,
    grokHome: C_GROK,
    grokSessionsDir: path.join(C_GROK, 'sessions'),
    desktopDataDir: C_DESK,
    grokBin: '',
    grokAppBin: '',
    disableGrokDetection: true,
    grokRunner: [NODE_BIN, MOCK_SCRIPT],
    grokAppRunner: [NODE_BIN, MOCK_SCRIPT],
    grokEnv: { MOCK_DIR },
    proxy: '',
    hookToken: HOOK_TOKEN,
    breakerLimit: 2,
    breakerCooldownMs: 600,
    breakerHardLimit: 4,
    claimLeaseMs: 3000,
    busyFallbackMs: 1000,
    wakeTimeoutMs: 5000,
    maxDeliverAttempts: 3,
    defaultWaitTimeoutS: 4,
    maxWaitTimeoutS: 8,
    scanTtlMs: 0
  }, null, 2));
  const cDaemon = spawn(NODE_BIN, [path.join(ROOT, 'daemon', 'server.js')], {
    cwd: ROOT,
    env: Object.assign({}, process.env, { BRIDGE_CONFIG: C_CFG }),
    stdio: 'ignore',
    windowsHide: true
  });
  let cRt = null;
  try {
    const deadline = Date.now() + 9000;
    while (Date.now() < deadline) {
      await sleep(100);
      try {
        const hr = await httpJson(C_PORT, 'GET', '/v1/health', { timeoutMs: 800 });
        if (hr.status === 200 && hr.data && hr.data.ok) {
          cRt = JSON.parse(fs.readFileSync(path.join(C_DATA, 'daemon.json'), 'utf8'));
          break;
        }
      } catch (e) { /* retry */ }
    }
    if (!cRt) throw new Error('cooldown test daemon failed to start');
    const cApi = (method, pathname, body, timeoutMs) =>
      httpJson(C_PORT, method, pathname, { token: cRt.token, body, timeoutMs: timeoutMs || 10000 });
    const cPair = async () => {
      const st = await cApi('GET', '/v1/debug/state');
      return (st.data.pairs || []).find((p) => p.pair_key === 'cd-a|cd-b');
    };

    await cApi('POST', '/v1/sessions/register', { session_id: 'cd-a', client: 'other', status: 'active', cwd: C_TMP });
    await cApi('POST', '/v1/sessions/register', { session_id: 'cd-b', client: 'other', status: 'active', cwd: C_TMP });

    // 1. A -> B 发 2 条并取走：达到 breakerLimit=2 进入软冷却
    let cr = await cApi('POST', '/v1/send', { from: 'cd-a', from_client: 'other', to: 'cd-b', text: 'cd-1', stage: 's' });
    const cdM1 = cr.data.message_id;
    await cApi('GET', '/v1/inbox?session_id=cd-b&unread_only=true');
    cr = await cApi('POST', '/v1/send', { from: 'cd-a', from_client: 'other', to: 'cd-b', text: 'cd-2', stage: 's' });
    const cdM2 = cr.data.message_id;
    await cApi('GET', '/v1/inbox?session_id=cd-b&unread_only=true');
    let p = await cPair();
    ok(p && p.paused === true && p.paused_by_limit === true && p.hard_paused === false && !!p.cooldown_until, 'Z1 满软上限进入软冷却（hard_paused=false, 有 cooldown_until）');
    ok(p.auto_rounds === 2 && p.total_auto_rounds === 2 && p.limit === 2 && p.hard_limit === 4, 'Z1 计数准确 auto_rounds=2 total_auto_rounds=2');

    // 2. 冷却期内 B 回复 cdM2（入队为 paused_by_limit），A 同时 wait-reply 不被提前踢出，冷却到期自动续发
    const cdWaitP = cApi('POST', '/v1/wait-reply', { msg_id: cdM2, timeout_s: 4 });
    await sleep(60);
    const tCoolStart = Date.now();
    cr = await cApi('POST', '/v1/send', { from: 'cd-b', from_client: 'other', to: 'cd-a', text: 'cd-reply-after-cool', stage: 's', reply_to: cdM2 });
    const cdM3 = cr.data.message_id;
    ok(cr.data.paused_by_limit === true && cr.data.message.status === 'paused_by_limit', 'Z2 冷却期内回信暂存 paused_by_limit');
    const cdWaitRes = await cdWaitP;
    const elapsedCool = Date.now() - tCoolStart;
    ok(cdWaitRes.data.replied === true && cdWaitRes.data.timed_out === false && cdWaitRes.data.reply && cdWaitRes.data.reply.id === cdM3, 'Z2 软冷却到期自动释放并通过 wait-reply 直接接回回信');
    ok(elapsedCool >= 450, `Z2 确实等待了软冷却窗口 (${elapsedCool}ms)`);
    p = await cPair();
    ok(p && p.paused === false && p.auto_rounds === 1 && p.total_auto_rounds === 3, 'Z2 冷却后 auto_rounds 重计为 1，total_auto_rounds 累计保持 3');

    // 3. 再投递 1 条达到硬上限 breakerHardLimit=4 → 硬刹车，wait-reply 立即返回 paused_by_limit
    cr = await cApi('POST', '/v1/send', { from: 'cd-a', from_client: 'other', to: 'cd-b', text: 'cd-4', stage: 's' });
    const cdM4 = cr.data.message_id;
    await cApi('GET', '/v1/inbox?session_id=cd-b&unread_only=true');
    p = await cPair();
    ok(p && p.paused === true && p.paused_by_limit === true && p.hard_paused === true && p.cooldown_until === null && p.total_auto_rounds === 4, 'Z3 达硬上限进入硬刹车（hard_paused=true, cooldown_until=null, total=4）');
    cr = await cApi('POST', '/v1/send', { from: 'cd-b', from_client: 'other', to: 'cd-a', text: 'cd-5-blocked', stage: 's', reply_to: cdM4 });
    const cdM5 = cr.data.message_id;
    ok(cr.data.paused_by_limit === true && cr.data.message.status === 'paused_by_limit', 'Z3 硬刹车后第 5 条 paused_by_limit');
    const tHard = Date.now();
    const hardWaitRes = await cApi('POST', '/v1/wait-reply', { msg_id: cdM4, timeout_s: 4 });
    ok(hardWaitRes.data.replied === false && hardWaitRes.data.paused_by_limit === true && hardWaitRes.data.delivery_status === 'paused_by_limit', 'Z3 硬刹车下 wait-reply 返回 paused_by_limit');
    ok(Date.now() - tHard < 500, 'Z3 硬刹车下 wait-reply 立即返回不等超时');

    // 4. resume 后全部计数归零，暂停的第 5 条自动释放
    cr = await cApi('POST', '/v1/breaker/resume', { target: 'cd-a|cd-b' });
    ok(cr.status === 200 && cr.data.released_messages === 1, 'Z4 resume 释放第 5 条');
    p = await cPair();
    ok(p && p.paused === false && p.hard_paused === false && p.auto_rounds === 0 && p.total_auto_rounds === 0, 'Z4 resume 后 auto_rounds 与 total_auto_rounds 均归零');
    const m5Info = await cApi('GET', `/v1/messages/${cdM5}`);
    ok(m5Info.data.message.status === 'queued', 'Z4 第 5 条恢复 queued');
    const unusedRef = cdM1;
    ok(!!unusedRef, 'Z4 清理完毕');
  } finally {
    if (cRt) {
      try { await httpJson(C_PORT, 'POST', '/v1/admin/shutdown', { token: cRt.token, body: {}, timeoutMs: 2000 }); } catch (e) { /* ignore */ }
    }
    const dl = Date.now() + 5000;
    while (Date.now() < dl && cDaemon.exitCode === null) await sleep(80);
    if (cDaemon.exitCode === null) { try { cDaemon.kill(); } catch (e) { /* ignore */ } }
  }

  /* ============ AA. Codex 已开窗口空闲自动取信（HUD 只读探测 + 官方 codex queue --resume） ============ */
  console.log('\n[AA] Codex 已开窗口空闲自动取信（HUD 只读探测 + 官方 codex queue）');
  const H_TMP = path.join(TMP, 'codex-hud-test');
  const H_DATA = path.join(H_TMP, 'data');
  const H_MOCK = path.join(H_TMP, 'mock-hud');
  const H_CODEX_MOCK = path.join(H_TMP, 'mock-codex');
  const H_GROK = path.join(H_TMP, 'grok-home');
  const H_DESK = path.join(H_TMP, 'desktop');
  const H_PROJ = path.join(H_TMP, 'project-x');
  for (const d of [H_DATA, H_MOCK, H_CODEX_MOCK, path.join(H_GROK, 'sessions'), H_DESK, H_PROJ]) fs.mkdirSync(d, { recursive: true });
  const H_PORT = 18900 + Math.floor(Math.random() * 200);
  const H_CFG = path.join(H_TMP, 'config.hud.json');
  const MOCK_HUD_SCRIPT = path.join(__dirname, 'mock-hud.js');
  const MOCK_CODEX_SCRIPT = path.join(__dirname, 'mock-codex.js');
  const writeHudState = (sessions) => fs.writeFileSync(path.join(H_MOCK, 'state.json'), JSON.stringify({ sessions }, null, 2));
  const readHudListCalls = () => {
    try {
      return fs.readFileSync(path.join(H_MOCK, 'list_calls.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    } catch (e) { return []; }
  };
  const readCodexQueued = () => {
    try {
      return fs.readFileSync(path.join(H_CODEX_MOCK, 'queued.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    } catch (e) { return []; }
  };
  const setCodexFail = (on) => {
    const p = path.join(H_CODEX_MOCK, 'fail.flag');
    if (on) fs.writeFileSync(p, '1');
    else if (fs.existsSync(p)) fs.unlinkSync(p);
  };
  fs.writeFileSync(H_CFG, JSON.stringify({
    port: H_PORT,
    dataDir: H_DATA,
    grokHome: H_GROK,
    grokSessionsDir: path.join(H_GROK, 'sessions'),
    desktopDataDir: H_DESK,
    grokBin: '',
    grokAppBin: '',
    agentHudBin: '',
    agentHudRunner: [NODE_BIN, MOCK_HUD_SCRIPT],
    codexBin: '',
    codexRunner: [NODE_BIN, MOCK_CODEX_SCRIPT],
    codexPollMs: 400,
    codexIdleRetryMs: 800,
    disableGrokDetection: true,
    grokRunner: [NODE_BIN, MOCK_SCRIPT],
    grokAppRunner: [NODE_BIN, MOCK_SCRIPT],
    grokEnv: { MOCK_DIR },
    proxy: '',
    hookToken: HOOK_TOKEN,
    breakerLimit: 20,
    breakerCooldownMs: 0,
    breakerHardLimit: 0,
    claimLeaseMs: 3000,
    busyFallbackMs: 1000,
    wakeTimeoutMs: 5000,
    maxDeliverAttempts: 3,
    defaultWaitTimeoutS: 3,
    maxWaitTimeoutS: 8,
    scanTtlMs: 0
  }, null, 2));
  const hDaemon = spawn(NODE_BIN, [path.join(ROOT, 'daemon', 'server.js')], {
    cwd: ROOT,
    env: Object.assign({}, process.env, { BRIDGE_CONFIG: H_CFG, MOCK_HUD_DIR: H_MOCK, MOCK_CODEX_DIR: H_CODEX_MOCK }),
    stdio: 'ignore',
    windowsHide: true
  });
  let hRt = null;
  try {
    const deadline = Date.now() + 9000;
    while (Date.now() < deadline) {
      await sleep(100);
      try {
        const hr = await httpJson(H_PORT, 'GET', '/v1/health', { timeoutMs: 800 });
        if (hr.status === 200 && hr.data && hr.data.ok) {
          hRt = JSON.parse(fs.readFileSync(path.join(H_DATA, 'daemon.json'), 'utf8'));
          break;
        }
      } catch (e) { /* retry */ }
    }
    if (!hRt) throw new Error('codex hud test daemon failed to start');
    const hApi = (method, pathname, body, timeoutMs) =>
      httpJson(H_PORT, method, pathname, { token: hRt.token, body, timeoutMs: timeoutMs || 10000 });
    const hMsg = async (id) => (await hApi('GET', `/v1/messages/${id}`)).data.message;

    // AA1. 未打开的 Codex 会话绝不新开/投递，且遵守退避不刷屏
    writeHudState([{
      client: 'codex',
      id: '01999999-closed-uuid',
      model: 'gpt-6.3-astra',
      project: H_PROJ,
      reachable: true,
      reason: 'Agent HUD 会在 Codex 桌面版里打开这个对话来送达。',
      state: 'idle',
      title: '未打开的历史对话'
    }]);
    await hApi('POST', '/v1/sessions/register', { session_id: 'gpt-6.3astra', client: 'codex', status: 'active', cwd: H_PROJ });
    await hApi('POST', '/v1/sessions/register', { session_id: 'grok-shell', client: 'other', status: 'active', cwd: H_PROJ });
    let hr = await hApi('POST', '/v1/send', { from: 'grok-shell', from_client: 'other', to: 'gpt-6.3astra', text: '测试不新开', stage: '3.1' });
    const hm1 = hr.data.message_id;
    await sleep(650);
    ok(readCodexQueued().length === 0, 'AA1 未打开的 Codex 对话绝不触发 codex queue（不新开 Codex）');
    ok((await hMsg(hm1)).status === 'queued', 'AA1 消息保持 queued 等待窗口打开');
    ok(readHudListCalls().length <= 2, `AA1 遵守退避不刷屏 (list_sessions=${readHudListCalls().length} 次)`);

    // AA2. 已打开但 running 态先不投；切换 idle 后自动走官方 codex queue --thread <UUID> --message ... --resume
    writeHudState([{
      client: 'codex',
      id: '01a2be23-open-uuid',
      model: 'gpt-6.3-astra',
      project: H_PROJ,
      reachable: true,
      reason: 'Codex 正开着这个对话，空闲时就会把消息当作新的一轮。',
      state: 'running',
      title: '负责修正复杂结构的专属救场会话'
    }]);
    await sleep(700);
    ok(readCodexQueued().length === 0, 'AA2 Codex 忙（running）时暂不投递');
    ok((await hMsg(hm1)).status === 'queued', 'AA2 忙时消息仍为 queued');

    writeHudState([{
      client: 'codex',
      id: '01a2be23-open-uuid',
      model: 'gpt-6.3-astra',
      project: H_PROJ,
      reachable: true,
      reason: 'Codex 正开着这个对话，空闲时就会把消息当作新的一轮。',
      state: 'idle',
      title: '负责修正复杂结构的专属救场会话'
    }]);
    await waitUntil(async () => (await hMsg(hm1)).status === 'delivered', 4000, 'AA2 空闲后自动投递');
    const hm1Done = await hMsg(hm1);
    ok(hm1Done.delivered_via === 'codex-queue', 'AA2 delivered_via=codex-queue');
    const q1 = readCodexQueued();
    ok(q1.length === 1 && q1[0].subcommand === 'queue' && q1[0].thread === '01a2be23-open-uuid' && q1[0].resume === true, 'AA2 调起官方 codex queue --thread <UUID> --resume');

    // AA3. codex queue 失败时 requeue 并遵守退避（不会瞬间 3 连炸打成 failed），恢复后自动重试成功
    await sleep(2700); // 等过 2.5s cooldown
    setCodexFail(true);
    hr = await hApi('POST', '/v1/send', { from: 'grok-shell', from_client: 'other', to: 'gpt-6.3astra', text: '测试失败退避与重试', stage: '3.1' });
    const hm2 = hr.data.message_id;
    await sleep(260);
    const hm2Mid = await hMsg(hm2);
    ok(hm2Mid.status === 'queued' && hm2Mid.attempts === 1, `AA3 失败后 requeue 且遵守退避未连炸 (status=${hm2Mid.status} attempts=${hm2Mid.attempts})`);
    setCodexFail(false);
    await waitUntil(async () => (await hMsg(hm2)).status === 'delivered', 4000, 'AA3 故障恢复后自动重试成功');
    ok((await hMsg(hm2)).delivered_via === 'codex-queue' && readCodexQueued().length === 2, 'AA3 重试后经 codex-queue 成功送达');
  } finally {
    if (hRt) {
      try { await httpJson(H_PORT, 'POST', '/v1/admin/shutdown', { token: hRt.token, body: {}, timeoutMs: 2000 }); } catch (e) { /* ignore */ }
    }
    const dl = Date.now() + 5000;
    while (Date.now() < dl && hDaemon.exitCode === null) await sleep(80);
    if (hDaemon.exitCode === null) { try { hDaemon.kill(); } catch (e) { /* ignore */ } }
  }

  /* ============ AB. Grok 桌面可见 --session-send 优先 + Antigravity 零空转不调 HUD ============ */
  console.log('\n[AB] Grok 桌面可见 --session-send 优先 + Antigravity 零空转');
  const P_TMP = path.join(TMP, 'desktop-pref-antigravity-test');
  const P_DATA = path.join(P_TMP, 'data');
  const P_MOCK = path.join(P_TMP, 'mock-hud');
  const P_GROK = path.join(P_TMP, 'grok-home');
  const P_DESK = path.join(P_TMP, 'desktop');
  const P_PROJ = path.join(P_TMP, 'project-y');
  for (const d of [P_DATA, P_MOCK, path.join(P_GROK, 'sessions'), P_DESK, P_PROJ]) fs.mkdirSync(d, { recursive: true });
  const P_PORT = 19100 + Math.floor(Math.random() * 200);
  const P_CFG = path.join(P_TMP, 'config.pref.json');
  const readPListCalls = () => {
    try {
      return fs.readFileSync(path.join(P_MOCK, 'list_calls.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    } catch (e) { return []; }
  };
  fs.writeFileSync(P_CFG, JSON.stringify({
    port: P_PORT,
    dataDir: P_DATA,
    grokHome: P_GROK,
    grokSessionsDir: path.join(P_GROK, 'sessions'),
    desktopDataDir: P_DESK,
    grokBin: '',
    grokAppBin: '',
    agentHudBin: '',
    agentHudRunner: [NODE_BIN, MOCK_HUD_SCRIPT],
    codexBin: '',
    codexRunner: [NODE_BIN, MOCK_CODEX_SCRIPT],
    codexPollMs: 300,
    codexIdleRetryMs: 500,
    desktopPreferSessionSend: true,
    disableGrokDetection: true,
    grokRunner: [NODE_BIN, MOCK_SCRIPT],
    grokAppRunner: [NODE_BIN, MOCK_SCRIPT],
    grokEnv: { MOCK_DIR },
    proxy: '',
    hookToken: HOOK_TOKEN,
    breakerLimit: 20,
    breakerCooldownMs: 0,
    breakerHardLimit: 0,
    claimLeaseMs: 3000,
    busyFallbackMs: 1000,
    wakeTimeoutMs: 5000,
    maxDeliverAttempts: 3,
    defaultWaitTimeoutS: 3,
    maxWaitTimeoutS: 8,
    scanTtlMs: 0
  }, null, 2));
  const pDaemon = spawn(NODE_BIN, [path.join(ROOT, 'daemon', 'server.js')], {
    cwd: ROOT,
    env: Object.assign({}, process.env, { BRIDGE_CONFIG: P_CFG, MOCK_HUD_DIR: P_MOCK }),
    stdio: 'ignore',
    windowsHide: true
  });
  let pRt = null;
  try {
    const deadline = Date.now() + 9000;
    while (Date.now() < deadline) {
      await sleep(100);
      try {
        const hr = await httpJson(P_PORT, 'GET', '/v1/health', { timeoutMs: 800 });
        if (hr.status === 200 && hr.data && hr.data.ok) {
          pRt = JSON.parse(fs.readFileSync(path.join(P_DATA, 'daemon.json'), 'utf8'));
          break;
        }
      } catch (e) { /* retry */ }
    }
    if (!pRt) throw new Error('pref test daemon failed to start');
    const pApi = (method, pathname, body, timeoutMs) =>
      httpJson(P_PORT, method, pathname, { token: pRt.token, body, timeoutMs: timeoutMs || 10000 });
    const pHook = (ep, body) => pApi('POST', `/v1/hook/${HOOK_TOKEN}/${ep}`, body);
    const pMsg = async (id) => (await pApi('GET', `/v1/messages/${id}`)).data.message;

    // AB1: Grok 桌面会话忙时 Stop Hook 放行不隐身 block，随后走可见 --session-send 投递
    await pApi('POST', '/v1/sessions/register', { session_id: 'g-pref-1', client: 'grok-desktop', desktop_session_id: 'desk-pref-1', status: 'active', cwd: P_PROJ });
    await pApi('POST', '/v1/sessions/register', { session_id: 'sender-ab', client: 'other', status: 'active', cwd: P_PROJ });
    await pHook('user-prompt', { sessionId: 'g-pref-1', prompt: '用户：忙', promptId: 'p-ab1', cwd: P_PROJ });
    let pr = await pApi('POST', '/v1/send', { from: 'sender-ab', from_client: 'other', to: 'g-pref-1', text: '可见进窗测试', stage: 's' });
    const pm1 = pr.data.message_id;
    const stopRes = await pHook('stop', { sessionId: 'g-pref-1', promptId: 'p-ab1', reason: 'end_turn', cwd: P_PROJ });
    ok(stopRes.status === 200 && !stopRes.data.decision, 'AB1 desktopPreferSessionSend 下 Stop Hook 放行不隐身 block');
    await waitUntil(async () => (await pMsg(pm1)).status === 'delivered', 4000, 'AB1 随后经 --session-send 投递');
    ok((await pMsg(pm1)).delivered_via === 'grok-session-send', 'AB1 delivered_via=grok-session-send（可见进窗）');

    // AB2: Antigravity 目标有 queued 消息时绝不空转拉起 HUD 进程（彻底杜绝 0.45s 刷屏）
    await pApi('POST', '/v1/sessions/register', { session_id: 'hakimi-v2-chassis', client: 'antigravity', status: 'active', cwd: P_PROJ });
    pr = await pApi('POST', '/v1/send', { from: 'sender-ab', from_client: 'other', to: 'hakimi-v2-chassis', text: '零空转测试', stage: 's' });
    const pm2 = pr.data.message_id;
    await sleep(600);
    ok(readPListCalls().length === 0, 'AB2 Antigravity 消息不触发任何 HUD 进程（零空转刷屏）');
    ok((await pMsg(pm2)).status === 'queued', 'AB2 Antigravity 消息安全保持 queued 等 bridge_inbox/wait_reply');
  } finally {
    if (pRt) {
      try { await httpJson(P_PORT, 'POST', '/v1/admin/shutdown', { token: pRt.token, body: {}, timeoutMs: 2000 }); } catch (e) { /* ignore */ }
    }
    const dl = Date.now() + 5000;
    while (Date.now() < dl && pDaemon.exitCode === null) await sleep(80);
    if (pDaemon.exitCode === null) { try { pDaemon.kill(); } catch (e) { /* ignore */ } }
  }

  /* ============ AC. 可执行路径失效自动回退与运行时热切 ============ */
  console.log('\n[AC] 可执行路径失效自动回退与运行时热切');
  const AC_TMP = path.join(TMP, 'codex-redetect-test');
  const AC_LOCAL = path.join(AC_TMP, 'localappdata');
  const AC_BIN_BASE = path.join(AC_LOCAL, 'OpenAI', 'Codex', 'bin');
  const AC_NEW_DIR = path.join(AC_BIN_BASE, 'new-hash-123');
  const AC_RG_DIR = path.join(AC_BIN_BASE, 'rg-only-999');
  const AC_NEW_EXE = path.join(AC_NEW_DIR, 'codex.exe');
  const AC_OLD_EXE = path.join(AC_BIN_BASE, 'old-deleted-000', 'codex.exe');
  fs.mkdirSync(AC_NEW_DIR, { recursive: true });
  fs.mkdirSync(AC_RG_DIR, { recursive: true });
  fs.writeFileSync(AC_NEW_EXE, 'stub-codex-v1');
  fs.writeFileSync(path.join(AC_RG_DIR, 'rg.exe'), 'stub-rg');
  const futureSec = Date.now() / 1000 + 60;
  fs.utimesSync(path.join(AC_RG_DIR, 'rg.exe'), futureSec, futureSec);

  const origLocalAppData = process.env.LOCALAPPDATA;
  const origBridgeCodexBin = process.env.BRIDGE_CODEX_BIN;
  const origPath = process.env.PATH;
  const origPathCap = process.env.Path;
  try {
    process.env.LOCALAPPDATA = AC_LOCAL;
    delete process.env.BRIDGE_CODEX_BIN;
    process.env.PATH = '';
    if (origPathCap !== undefined) process.env.Path = '';

    // AC1: 配置加载时写死的旧哈希路径失效，自动回退重探到新哈希目录 codex.exe（忽略无 codex.exe 的较新目录）
    if (process.platform === 'win32') {
      const acCfg = loadConfig({ codexBin: AC_OLD_EXE, disableGrokDetection: false });
      ok(acCfg.codexBin === AC_NEW_EXE, `AC1 loadConfig 旧路径失效自动回退新哈希目录 (got=${acCfg.codexBin})`);

      // AC2: 运行时热切：v1 被删并换成 v2 后，resolveCodexCommand 自动切到 v2 并回写 cfg.codexBin
      const AC_V2_DIR = path.join(AC_BIN_BASE, 'hash-v2-456');
      const AC_V2_EXE = path.join(AC_V2_DIR, 'codex.exe');
      const liveCfg = { codexBin: AC_NEW_EXE, codexRunner: [], disableGrokDetection: false };
      let cmd = codexHud.resolveCodexCommand(liveCfg, 't1', 'hello');
      ok(cmd && cmd.exe === AC_NEW_EXE, 'AC2a 运行时初始命中 hash v1');
      fs.unlinkSync(AC_NEW_EXE);
      fs.mkdirSync(AC_V2_DIR, { recursive: true });
      fs.writeFileSync(AC_V2_EXE, 'stub-codex-v2');
      cmd = codexHud.resolveCodexCommand(liveCfg, 't1', 'hello');
      ok(cmd && cmd.exe === AC_V2_EXE && liveCfg.codexBin === AC_V2_EXE, `AC2b v1 删除后热切换至 v2 并更新 cfg.codexBin (got=${cmd && cmd.exe})`);
    } else {
      ok(true, 'AC1/AC2 非 Windows 平台跳过 OpenAI/Codex/bin 哈希目录扫描');
    }

    // AC3: disableGrokDetection=true 时不越界探测
    const disCfg = { codexBin: AC_OLD_EXE, codexRunner: [], disableGrokDetection: true };
    const disCmd = codexHud.resolveCodexCommand(disCfg, 't1', 'hello');
    ok(disCmd === null && disCfg.codexBin === AC_OLD_EXE, 'AC3 disableGrokDetection=true 时不越界探测真实本机路径');
  } finally {
    if (origLocalAppData === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = origLocalAppData;
    if (origBridgeCodexBin === undefined) delete process.env.BRIDGE_CODEX_BIN; else process.env.BRIDGE_CODEX_BIN = origBridgeCodexBin;
    if (origPath === undefined) delete process.env.PATH; else process.env.PATH = origPath;
    if (origPathCap === undefined) delete process.env.Path; else process.env.Path = origPathCap;
  }

  // AC4: 缺 codexBin 时不再静默装死，写 missing codexBin 告警且消息保持 queued
  const M_TMP = path.join(TMP, 'missing-codex-bin-test');
  const M_DATA = path.join(M_TMP, 'data');
  const M_MOCK = path.join(M_TMP, 'mock-hud');
  const M_GROK = path.join(M_TMP, 'grok-home');
  const M_DESK = path.join(M_TMP, 'desktop');
  const M_PROJ = path.join(M_TMP, 'project-z');
  for (const d of [M_DATA, M_MOCK, path.join(M_GROK, 'sessions'), M_DESK, M_PROJ]) fs.mkdirSync(d, { recursive: true });
  const M_PORT = 19300 + Math.floor(Math.random() * 200);
  const M_CFG = path.join(M_TMP, 'config.missing.json');
  fs.writeFileSync(M_CFG, JSON.stringify({
    port: M_PORT,
    dataDir: M_DATA,
    grokHome: M_GROK,
    grokSessionsDir: path.join(M_GROK, 'sessions'),
    desktopDataDir: M_DESK,
    grokBin: '',
    grokAppBin: '',
    agentHudBin: '',
    agentHudRunner: [NODE_BIN, MOCK_HUD_SCRIPT],
    codexBin: '',
    codexRunner: [],
    codexPollMs: 300,
    codexIdleRetryMs: 500,
    disableGrokDetection: true,
    grokRunner: [NODE_BIN, MOCK_SCRIPT],
    grokAppRunner: [NODE_BIN, MOCK_SCRIPT],
    grokEnv: { MOCK_DIR },
    proxy: '',
    hookToken: HOOK_TOKEN,
    breakerLimit: 20,
    breakerCooldownMs: 0,
    breakerHardLimit: 0,
    claimLeaseMs: 3000,
    busyFallbackMs: 1000,
    wakeTimeoutMs: 5000,
    maxDeliverAttempts: 3,
    defaultWaitTimeoutS: 3,
    maxWaitTimeoutS: 8,
    scanTtlMs: 0
  }, null, 2));
  const mDaemon = spawn(NODE_BIN, [path.join(ROOT, 'daemon', 'server.js')], {
    cwd: ROOT,
    env: Object.assign({}, process.env, { BRIDGE_CONFIG: M_CFG, MOCK_HUD_DIR: M_MOCK }),
    stdio: 'ignore',
    windowsHide: true
  });
  let mRt = null;
  try {
    const deadline = Date.now() + 9000;
    while (Date.now() < deadline) {
      await sleep(100);
      try {
        const hr = await httpJson(M_PORT, 'GET', '/v1/health', { timeoutMs: 800 });
        if (hr.status === 200 && hr.data && hr.data.ok) {
          mRt = JSON.parse(fs.readFileSync(path.join(M_DATA, 'daemon.json'), 'utf8'));
          break;
        }
      } catch (e) { /* retry */ }
    }
    if (!mRt) throw new Error('missing-codex-bin test daemon failed to start');
    const mApi = (method, pathname, body, timeoutMs) =>
      httpJson(M_PORT, method, pathname, { token: mRt.token, body, timeoutMs: timeoutMs || 10000 });
    await mApi('POST', '/v1/sessions/register', { session_id: 'codex-missing', client: 'codex', status: 'active', cwd: M_PROJ });
    await mApi('POST', '/v1/sessions/register', { session_id: 'sender-ac', client: 'other', status: 'active', cwd: M_PROJ });
    const mr = await mApi('POST', '/v1/send', { from: 'sender-ac', from_client: 'other', to: 'codex-missing', text: '缺二进制告警测试', stage: 's' });
    const mm1 = mr.data.message_id;
    const mLogPath = path.join(M_DATA, 'daemon.log');
    await waitUntil(() => fs.existsSync(mLogPath) && /missing codexBin/.test(fs.readFileSync(mLogPath, 'utf8')), 3000, 'AC4 daemon.log 出现 missing codexBin 告警');
    const mStatus = (await mApi('GET', `/v1/messages/${mm1}`)).data.message.status;
    ok(mStatus === 'queued', `AC4 缺失 codexBin 时写告警日志且消息保持 queued (status=${mStatus})`);
  } finally {
    if (mRt) {
      try { await httpJson(M_PORT, 'POST', '/v1/admin/shutdown', { token: mRt.token, body: {}, timeoutMs: 2000 }); } catch (e) { /* ignore */ }
    }
    const dl = Date.now() + 5000;
    while (Date.now() < dl && mDaemon.exitCode === null) await sleep(80);
    if (mDaemon.exitCode === null) { try { mDaemon.kill(); } catch (e) { /* ignore */ } }
  }

  console.log(`\n全部通过（${checks} 项断言）。临时数据: ${TMP}`);
}

main().catch(async (e) => {
  console.error('\n测试失败:', e && e.stack || e);
  try {
    const dlog = path.join(DATA, 'daemon.log');
    if (fs.existsSync(dlog)) console.error('--- daemon.log tail ---\n' + fs.readFileSync(dlog, 'utf8').slice(-3500));
    const st = await api('GET', '/v1/debug/state');
    console.error('--- debug state ---\n' + JSON.stringify(st.data).slice(0, 1500));
  } catch (e2) { /* ignore */ }
  try { await stopDaemon(); } catch (e3) { /* ignore */ }
  process.exit(1);
});
