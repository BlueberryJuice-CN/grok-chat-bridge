#!/usr/bin/env node
'use strict';

/**
 * 隔离验收（只在 grok-chat-bridge/tmp 下建临时测试会话与文件，不碰用户的 已有工作会话内容）：
 *  1. 已有会话自动识别：bridge_list_sessions(all=true) 看到 7 个【grok...】+ 永久别名 + desktop<->agent 映射
 *  2. Grok ↔ Grok：两个临时会话 1 轮自动问答（带 stage + 本地文件指针）+ 实时 8 轮熔断
 *  3. Grok ↔ MCP 模拟端(合规模拟端)：MCP stdio + bridge_wait_reply 长连接，带 stage/file 指针双向
 *  4. standby 隐藏 + 精确别名唤醒原 session_id
 *
 * 测试用项目级 .grok/hooks + .mcp.json 加载与插件等价的内容（GROK_FOLDER_TRUST=0 仅对测试子进程生效），
 * 不改全局 Grok 配置；Grok 子进程由测试总机按配置唤醒。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { loadConfig } = require('../lib/config');
const { httpJson } = require('../lib/client');
const { McpClient } = require('./mcp-client');

const ROOT = path.resolve(__dirname, '..');
const STAMP = Date.now();
const TMP = path.join(ROOT, 'tmp', `accept-${STAMP}`);
const WS = path.join(TMP, 'ws');
const DATA = path.join(TMP, 'data');
fs.mkdirSync(path.join(WS, '.grok', 'hooks'), { recursive: true });
fs.mkdirSync(path.join(WS, 'handoff', 'orders'), { recursive: true });
fs.mkdirSync(path.join(WS, 'handoff', 'reports'), { recursive: true });
fs.mkdirSync(DATA, { recursive: true });

// 读取本机真实配置（config.local.json），再派生隔离测试配置
const realCfg = loadConfig();
const PORT = 18700 + Math.floor(Math.random() * 200);
const TEST_CFG_PATH = path.join(TMP, 'config.test.json');
const testCfgObj = {
  port: PORT,
  dataDir: DATA,
  grokHome: realCfg.grokHome,
  grokSessionsDir: realCfg.grokSessionsDir,
  desktopDataDir: realCfg.desktopDataDir,
  grokBin: realCfg.grokBin,
  grokAppBin: realCfg.grokAppBin,
  nodeBin: realCfg.nodeBin,
  proxy: realCfg.proxy,
  hookToken: 'accept-hook-token-' + STAMP,
  breakerLimit: 8,
  busyFallbackMs: 3000,
  wakeTimeoutMs: 240000,
  claimLeaseMs: 15000,
  defaultWaitTimeoutS: 30,
  maxWaitTimeoutS: 600,
  grokWakeArgs: ['--always-approve'],
  grokEnv: { GROK_FOLDER_TRUST: '0' }
};
fs.writeFileSync(TEST_CFG_PATH, JSON.stringify(testCfgObj, null, 2));
process.env.BRIDGE_CONFIG = TEST_CFG_PATH;
const TCFG = loadConfig();
if (TCFG.port !== PORT) throw new Error('测试配置未生效');
const NODE = TCFG.nodeBin || process.execPath;
const GROK = TCFG.grokBin;

// 测试工作区：与插件等价的 hooks + MCP（项目级，仅本测试 cwd 生效）
function render(templateFile, outFile, vars) {
  let text = fs.readFileSync(templateFile, 'utf8');
  for (const [k, v] of Object.entries(vars)) text = text.split('{{' + k + '}}').join(JSON.stringify(String(v)).slice(1, -1));
  JSON.parse(text);
  fs.writeFileSync(outFile, text, 'utf8');
}
render(path.join(ROOT, 'grok-plugin', 'hooks', 'hooks.template.json'), path.join(WS, '.grok', 'hooks', 'bridge-hooks.json'), { BASE_URL: TCFG.baseUrl, HOOK_TOKEN: TCFG.hookToken });
render(path.join(ROOT, 'grok-plugin', '.mcp.json.template'), path.join(WS, '.mcp.json'), {
  NODE_BIN: NODE,
  MCP_SERVER: path.join(ROOT, 'mcp', 'server.js'),
  ROOT
});

const TOKEN = 'BRIDGE-OK-7788';
fs.writeFileSync(path.join(WS, 'handoff', 'manifest.json'), JSON.stringify({
  stage: 'stage-1',
  orders: ['handoff/orders/order-001.md'],
  reports: ['handoff/reports/report-001.md'],
  token: TOKEN
}, null, 2));
fs.writeFileSync(path.join(WS, 'handoff', 'orders', 'order-001.md'), `# 订单 001\n\n- stage: stage-1\n- token: ${TOKEN}\n- 要求：读取本文件后按 manifest 回复。\n`);
fs.writeFileSync(path.join(WS, 'handoff', 'reports', 'report-001.md'), `# 报告 001\n\n- 状态：ok\n- token: ${TOKEN}\n`);

let daemon = null;
let rt = null;
let checks = 0;
const results = [];

function ok(cond, label, extra) {
  checks++;
  if (!cond) throw new Error('断言失败: ' + label + (extra !== undefined ? ' | ' + JSON.stringify(extra) : ''));
  console.log('  ✓ ' + label);
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function startDaemon() {
  daemon = spawn(NODE, [path.join(ROOT, 'daemon', 'server.js')], {
    cwd: ROOT,
    env: Object.assign({}, process.env, { BRIDGE_CONFIG: TEST_CFG_PATH }),
    stdio: 'ignore',
    windowsHide: true
  });
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    await sleep(120);
    try {
      const r = await httpJson(PORT, 'GET', '/v1/health', { timeoutMs: 1000 });
      if (r.status === 200 && r.data.ok) {
        rt = JSON.parse(fs.readFileSync(TCFG.runtimePath, 'utf8'));
        return;
      }
    } catch (e) { /* retry */ }
  }
  throw new Error('测试总机启动失败');
}

async function stopDaemon() {
  try { await httpJson(PORT, 'POST', '/v1/admin/shutdown', { token: rt.token, body: {}, timeoutMs: 2000 }); } catch (e) { /* ignore */ }
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    try { await httpJson(PORT, 'GET', '/v1/health', { timeoutMs: 400 }); } catch (e) { break; }
    await sleep(100);
  }
  if (daemon && daemon.exitCode === null) { try { daemon.kill(); } catch (e) { /* ignore */ } }
}

async function api(method, pathname, body, timeoutMs) {
  return httpJson(PORT, method, pathname, { token: rt.token, body, timeoutMs: timeoutMs || 20000 });
}

function runGrok(args, extraEnv) {
  return new Promise((resolve) => {
    const env = Object.assign({}, process.env, testCfgObj.grokEnv, extraEnv || {});
    if (TCFG.proxy) {
      env.HTTPS_PROXY = TCFG.proxy; env.HTTP_PROXY = TCFG.proxy; env.https_proxy = TCFG.proxy; env.http_proxy = TCFG.proxy;
      env.NO_PROXY = '127.0.0.1,localhost,::1'; env.no_proxy = env.NO_PROXY;
    }
    const child = spawn(GROK, args, { cwd: WS, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    const timer = setTimeout(() => { try { child.kill(); } catch (e) { /* ignore */ } }, 260000);
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, stdout, stderr: stderr + '\n' + e.message }); });
  });
}

async function warmup(name, prompt) {
  const id = crypto.randomUUID();
  const r = await runGrok(['-p', prompt, '-s', id, '--output-format', 'json', '--always-approve']);
  let parsed = null;
  try { parsed = JSON.parse(r.stdout); } catch (e) { /* ignore */ }
  if (r.code !== 0 || !parsed || parsed.is_error) {
    throw new Error(`warmup ${name} 失败 code=${r.code}\nstdout=${r.stdout.slice(0, 1500)}\nstderr=${r.stderr.slice(-1500)}`);
  }
  const claim = await api('POST', '/v1/sessions/claim-alias', { session_id: id, client: 'grok', alias: name, stage: 'stage-1', status: 'active' });
  if (claim.status !== 200 || !claim.data.ok) throw new Error(`claim alias ${name} 失败: ${JSON.stringify(claim.data)}`);
  console.log(`  [${name}] session=${id} warmup=${JSON.stringify(parsed.result || parsed.text || '').slice(0, 60)}`);
  return id;
}

async function pollUntil(fn, timeoutMs, label, interval = 500) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await sleep(interval);
  }
  throw new Error(`等待超时: ${label}`);
}

function findSessionDir(sessionId) {
  const stack = [TCFG.grokSessionsDir];
  while (stack.length) {
    const cur = stack.pop();
    let ents;
    try { ents = fs.readdirSync(cur, { withFileTypes: true }); } catch (e) { continue; }
    for (const e of ents) {
      const p = path.join(cur, e.name);
      if (e.isDirectory()) {
        if (e.name === sessionId) return p;
        stack.push(p);
      }
    }
  }
  return null;
}

function readHistory(sessionId) {
  const dir = findSessionDir(sessionId);
  if (!dir) return '';
  try { return fs.readFileSync(path.join(dir, 'chat_history.jsonl'), 'utf8'); } catch (e) { return ''; }
}

function readMessagesFile() {
  try { return JSON.parse(fs.readFileSync(path.join(DATA, 'messages.json'), 'utf8')); } catch (e) { return []; }
}

async function main() {
  await startDaemon();
  console.log('隔离测试总机:', TCFG.baseUrl, 'data:', DATA);

  /* ---------- 1. 已有会话自动识别 ---------- */
  console.log('\n[1] 已有会话自动识别（零重建）');
  // 预期别名不写死在源码里：由环境变量 BRIDGE_EXPECT_ALIASES 提供（逗号分隔）；
  // 未提供时只做通用断言（至少识别到带【别名】的已有会话）。
  const expected = (process.env.BRIDGE_EXPECT_ALIASES || '').split(',').map((s) => s.trim()).filter(Boolean);
  const list = await api('GET', '/v1/sessions?all=true');
  ok(list.status === 200 && list.data.ok, 'bridge_list_sessions(all=true) 成功');
  if (expected.length) {
    for (const alias of expected) {
      const s = list.data.sessions.find((x) => x.aliases.includes(alias));
      ok(!!s, `识别已有会话【${alias}】`, s || alias);
      ok(!!s && s.client === 'grok-desktop' && !!s.desktop_session_id && s.status === 'standby', `【${alias}】映射 desktop<->agent 且默认 standby`, s && { client: s.client, desktop: s.desktop_session_id, sid: s.session_id, status: s.status });
    }
  } else {
    ok(list.data.sessions.some((s) => s.aliases.length > 0), '至少识别到带【别名】的已有会话（设置 BRIDGE_EXPECT_ALIASES 可逐个断言）');
  }
  const defList = await api('GET', '/v1/sessions');
  ok(!defList.data.sessions.some((s) => expected.some((a) => s.aliases.includes(a))), '默认列表不刷屏（不含 standby 老会话）');
  results.push('1 已有会话自动识别');

  /* ---------- 2. Grok ↔ Grok 1 轮自动问答 ---------- */
  console.log('\n[2] Grok ↔ Grok 1 轮自动问答（免复制、免定时）');
  const promptA = '你是桥接测试会话，永久别名 test-a。以后收到以 [grok-chat-bridge msg= 开头的消息时：只阅读并理解，不要回信（除非该消息明确要求你回复）。除此之外不要主动发消息。现在请只回复：READY-A';
  const promptB = '你是桥接测试会话，永久别名 test-b。以后收到以 [grok-chat-bridge msg= 开头的消息时：读取卡片 files 里给出的本地文件（相对路径按工作目录解析），然后用桥接 MCP 工具 bridge_send 回复卡片里 from= 指定的会话一次：回复正文必须包含文件 manifest.json 里的 token 值，stage 用文件里的 stage 值，并把 handoff/reports/report-001.md 作为 files 指针带上；每个 msg id 只回复一次。现在请只回复：READY-B';
  const AID = await warmup('test-a', promptA);
  const BID = await warmup('test-b', promptB);
  ok((await api('GET', `/v1/messages/none`)).status === 404, '消息查询接口可用');

  const send1 = await api('POST', '/v1/send', {
    from: AID, from_client: 'grok', to: 'test-b', stage: 'stage-1', files: ['handoff/manifest.json'], require_reply: true,
    text: '你好 test-b：请读取我给的本地黑板指针 handoff/manifest.json，把里面的 token 值用 bridge_send 回复给 test-a（stage 用 manifest 里的值，附上报告指针）。'
  });
  ok(send1.status === 200 && send1.data.ok && ['queued', 'claimed', 'delivered'].includes(send1.data.message.status), 'A→B 消息入队并立即触发事件驱动投递', send1.data);
  const m1 = send1.data.message_id;

  const replyMsg = await pollUntil(async () => {
    const ib = await api('GET', `/v1/inbox?session_id=${AID}`);
    if (ib.status !== 200 || !ib.data) return null;
    const hit = ib.data.messages.find((m) => m.from === BID && String(m.text || '').includes(TOKEN));
    if (!hit) return null;
    const mm = await api('GET', `/v1/messages/${hit.id}`);
    return mm.data && mm.data.message && mm.data.message.status === 'delivered' ? mm.data.message : null;
  }, 200000, 'B 回复 A 并被投递');

  ok(!!replyMsg && replyMsg.reply_to === m1, 'B 的回复自动关联 reply_to=首条消息', replyMsg && { id: replyMsg.id, reply_to: replyMsg.reply_to });
  ok(replyMsg.stage === 'stage-1', '回复携带 stage=stage-1', replyMsg.stage);
  ok(Array.isArray(replyMsg.files) && replyMsg.files.length > 0 && /report-001\.md$/.test(replyMsg.files[0].path) && replyMsg.files[0].exists === true, '回复携带本地文件指针（报告直读路径）', replyMsg.files);
  ok(replyMsg.delivered_via === 'grok-cli', '回复由总机唤醒 Grok CLI (-p -r) 投递', replyMsg.delivered_via);

  const firstMsg = (await api('GET', `/v1/messages/${m1}`)).data.message;
  ok(firstMsg.status === 'delivered' && firstMsg.delivered_via === 'grok-cli' && firstMsg.claimed_by === 'daemon', '首条消息由总机认领并通过 grok -p -r 投递（单次）', { status: firstMsg.status, via: firstMsg.delivered_via, by: firstMsg.claimed_by });
  ok(firstMsg.transitions.map((t) => t.status).join('>') === 'queued>claimed>delivered', '首条消息状态迁移 queued>claimed>delivered');

  const histA = readHistory(AID);
  const histB = readHistory(BID);
  ok(histA.includes('[grok-chat-bridge msg=') && histA.includes(TOKEN) && histA.includes('stage=stage-1'), 'A 的会话历史收到 B 的回复卡片（含 token/stage）');
  ok(histB.includes('[grok-chat-bridge msg=') && (histB.includes('handoff\\\\manifest.json') || histB.includes('handoff\\manifest.json') || histB.includes('handoff/manifest.json')), 'B 的会话历史收到带文件指针的卡片');
  results.push('2 Grok↔Grok 1 轮自动问答');

  /* ---------- 3. Grok ↔ MCP 模拟端（合规 MCP 长连接模拟端） ---------- */
  console.log('\n[3] Grok ↔ MCP 模拟端(模拟端)：MCP stdio + bridge_wait_reply 长连接双向');
  const promptC = '你是桥接测试会话 test-c，永久别名 bridge-grok。以后收到以 [grok-chat-bridge msg= 开头的消息时：读取卡片 files 里给出的本地文件（相对路径按工作目录解析），把文件里的 token 值用桥接 MCP 工具 bridge_send 回复给卡片 from= 指定的会话，stage 用文件里的 stage 值，并把 handoff/reports/report-001.md 作为 files 指针一起带上；每个 msg id 只回复一次。现在请只回复：READY-C';
  const CID = await warmup('bridge-grok', promptC);

  const sim = new McpClient({
    env: { BRIDGE_CONFIG: TEST_CFG_PATH, BRIDGE_SESSION_ID: 'ag-sim-1', BRIDGE_CLIENT: 'antigravity' },
    cwd: WS,
    nodeBin: NODE
  });
  const init = await sim.initialize();
  ok(init && init.serverInfo && init.serverInfo.name === 'grok-chat-bridge', 'MCP initialize 成功');
  const toolsList = await sim.request('tools/list', {});
  const names = (toolsList.result && toolsList.result.tools || []).map((t) => t.name).sort();
  ok(JSON.stringify(names) === JSON.stringify(['bridge_claim_alias', 'bridge_inbox', 'bridge_list_sessions', 'bridge_send', 'bridge_wait_reply']), 'MCP 暴露 5 个工具', names);
  const aliasRes = await sim.tool('bridge_claim_alias', { alias: 'worker:stage-1', stage: 'stage-1', status: 'active' });
  ok(aliasRes.ok === true && aliasRes.session.aliases.includes('worker:stage-1'), 'MCP 模拟端模拟端绑定永久别名 worker:stage-1');
  const listActive = await sim.tool('bridge_list_sessions', { all: false });
  ok(listActive.sessions.some((s) => s.aliases.includes('worker:stage-1')), 'bridge_list_sessions 看到 worker:stage-1（active）');
  const allList = await sim.tool('bridge_list_sessions', { all: true });
  if (expected.length) ok(expected.every((a) => allList.sessions.some((s) => s.aliases.includes(a))), 'bridge_list_sessions(all=true) 看到全部预期老会话');
  else ok(allList.sessions.some((s) => s.aliases.length > 0), 'bridge_list_sessions(all=true) 列出带别名的历史会话');
  const listCwd = await sim.tool('bridge_list_sessions', { all: true, cwd_filter: path.basename(WS) });
  ok(listCwd.sessions.length >= 1, 'cwd_filter 生效');

  const t0 = Date.now();
  const send3 = await sim.tool('bridge_send', {
    to: 'bridge-grok', stage: 'stage-1', files: ['handoff/manifest.json'], require_reply: true,
    text: '来自MCP 模拟端模拟端的请求：请读取 handoff/manifest.json，把 token 值用 bridge_send 回复 worker:stage-1，stage 用文件里的值，并带上报告指针。'
  });
  ok(send3.ok === true && send3.message && send3.message.id, 'MCP 模拟端→Grok bridge_send 入队', send3);
  const m3 = send3.message_id;
  const wr = await sim.tool('bridge_wait_reply', { msg_id: m3, timeout_s: 150 }, 190000);
  const waitMs = Date.now() - t0;
  ok(wr.replied === true && wr.timed_out === false, `bridge_wait_reply 长连接一次性等到 Grok 回复（${waitMs}ms，无轮询）`, wr);
  const rep3 = wr.reply || {};
  ok(rep3.from === CID && String(rep3.text || '').includes(TOKEN), '收到的是 Grok 的回复且含文件里的 token', rep3.text);
  ok(rep3.stage === 'stage-1' && Array.isArray(rep3.files) && /report-001\.md$/.test(rep3.files[0].path) && rep3.files[0].exists === true, 'Grok 回复携带 stage 与报告文件指针', { stage: rep3.stage, files: rep3.files });
  ok(rep3.delivered_via === 'mcp-wait-reply', '回复经 mcp-wait-reply 通道投递', rep3.delivered_via);
  const ibAfter = await sim.tool('bridge_inbox', { unread_only: true });
  ok(!ibAfter.messages.some((m) => String(m.text || '').includes(TOKEN)), 'wait_reply 取走的回复不会在 inbox 重复');
  results.push('3 Grok↔MCP 模拟端(MCP 长连接) 双向');

  /* ---------- 4. standby 隐藏 + 点名唤醒原 session_id ---------- */
  console.log('\n[4] standby 老会话唤醒');
  const setSb = await api('POST', '/v1/sessions/claim-alias', { session_id: BID, client: 'grok', alias: 'test-b', status: 'standby' });
  ok(setSb.status === 200 && setSb.data.session.status === 'standby', 'test-b 标为 standby');
  const def2 = await api('GET', '/v1/sessions');
  ok(!def2.data.sessions.some((s) => s.session_id === BID), '默认列表隐藏 standby 的 test-b');
  const all2 = await api('GET', '/v1/sessions?all=true');
  ok(all2.data.sessions.some((s) => s.session_id === BID && s.status === 'standby'), 'all=true 可见 standby');
  const histBlenBefore = readHistory(BID).length;
  const send4 = await sim.tool('bridge_send', { to: 'test-b', stage: 'wake-test', require_reply: true, text: 'standby 唤醒测试：请用 bridge_send 回复 worker:stage-1，回复内容必须包含 WOKEN-4。' });
  ok(send4.ok === true && send4.woke_standby === true && send4.to.status === 'active', '精确点名永久别名唤醒 standby（woke_standby=true）', send4);
  const m4 = send4.message_id;
  const wr4 = await sim.tool('bridge_wait_reply', { msg_id: m4, timeout_s: 150 }, 190000);
  ok(wr4.replied === true && wr4.reply && String(wr4.reply.text || '').length > 0, '被唤醒的 test-b 回复了原会话', wr4.reply && wr4.reply.text);
  const histBafter = readHistory(BID);
  ok(histBafter.length > histBlenBefore && histBafter.includes('standby 唤醒测试'), '唤醒发生在原 session_id 的历史里（未新建会话）');
  const m4msg = (await api('GET', `/v1/messages/${m4}`)).data.message;
  ok(m4msg.delivered_via === 'grok-cli' && m4msg.to === BID, '唤醒投递走原 agentSessionId 的 grok -p -r', { via: m4msg.delivered_via, to: m4msg.to });
  const listAfterWake = await sim.tool('bridge_list_sessions', { all: false });
  ok(listAfterWake.sessions.some((s) => s.session_id === BID && s.status === 'active'), '被唤醒后 test-b 回到 active 列表');
  sim.close();
  results.push('4 standby 隐藏 + 点名唤醒原 session');

  /* ---------- 5. 实时 8 轮熔断（两个临时 Grok 会话自动互聊） ---------- */
  console.log('\n[5] 实时熔断：两个临时 Grok 会话连续自动互聊直到第 8 轮暂停');
  const loopPrompt = (tag) => `你是自动互聊测试会话，永久别名 ${tag}。规则：每当收到一条以 [grok-chat-bridge msg= 开头的新消息时，立刻用桥接 MCP 工具 bridge_send 给卡片 from= 指定的会话回复一条短消息，内容为 "ack-" 加上卡片开头的 msg= 后面的 id；同一个 msg id 只回复一次；不要调用其它工具、不要读文件。现在请只回复：READY-${tag}`;
  const DID = await warmup('loop-d', loopPrompt('loop-d'));
  const EID = await warmup('loop-e', loopPrompt('loop-e'));
  const trig = await api('POST', '/v1/send', { from: DID, from_client: 'grok', to: 'loop-e', stage: 'loop', text: '开始自动互聊' });
  ok(trig.status === 200 && trig.data.ok, '触发自动互聊（由 loop-d 发给 loop-e）');
  const pairInfo = await pollUntil(async () => {
    const st = await api('GET', '/v1/debug/state');
    if (st.status !== 200) return null;
    const p = st.data.pairs.find((x) => x.sessions.includes(DID) && x.sessions.includes(EID));
    if (p && p.paused_by_limit === true) return p;
    const msgs = readMessagesFile().filter((m) => (m.from === DID && m.to === EID) || (m.from === EID && m.to === DID));
    if (msgs.some((m) => m.status === 'failed')) {
      throw new Error('自动互聊出现 failed 消息: ' + JSON.stringify(msgs.filter((m) => m.status === 'failed').map((m) => ({ id: m.id, err: m.last_error }))));
    }
    return null;
  }, 260000, '实时 8 轮熔断触发');
  ok(pairInfo.auto_rounds === 8 && pairInfo.paused === true && pairInfo.paused_by_limit === true, '连续 8 轮后自动暂停并标记 paused_by_limit', pairInfo);
  // 等第 8 条被唤醒的一方尝试回复第 9 条（应被熔断暂存）
  const pausedMsg = await pollUntil(async () => {
    const msgs = readMessagesFile().filter((m) => ((m.from === DID && m.to === EID) || (m.from === EID && m.to === DID)) && m.status === 'paused_by_limit');
    return msgs.length ? msgs[0] : null;
  }, 90000, '第 9 条回复被熔断暂存');
  const pairMsgs = readMessagesFile().filter((m) => (m.from === DID && m.to === EID) || (m.from === EID && m.to === DID));
  const delivered = pairMsgs.filter((m) => m.status === 'delivered');
  ok(delivered.length === 8, `熔断后只投递了 8 条（实际 ${delivered.length}）`, delivered.length);
  const pausedMsgs = pairMsgs.filter((m) => m.status === 'paused_by_limit');
  ok(pausedMsgs.length >= 1 && pausedMsg && pausedMsg.status === 'paused_by_limit', '第 9 条回复被暂存 paused_by_limit，等待用户放行', { count: pausedMsgs.length, id: pausedMsg && pausedMsg.id });
  const stAfter = await api('GET', '/v1/debug/state');
  const stillPaused = stAfter.data.pairs.find((x) => x.sessions.includes(DID) && x.sessions.includes(EID));
  ok(stillPaused && stillPaused.paused === true, '熔断器未被后续消息绕过');
  results.push('5 实时 8 轮熔断生效');

  await stopDaemon();
  console.log('\n════════════════════════════════════');
  console.log(`全部验收通过（${checks} 项断言）`);
  for (const r of results) console.log(' · ' + r);
  console.log('测试数据目录:', TMP);
  console.log('临时会话（均在 grok-chat-bridge/tmp 工作区，未碰用户 已有工作会话）:');
  console.log('  test-a=' + AID);
  console.log('  test-b=' + BID);
  console.log('  bridge-grok=' + CID);
  console.log('  loop-d=' + DID);
  console.log('  loop-e=' + EID);
}

main().catch(async (e) => {
  console.error('\n验收失败:', e && e.stack || e);
  try {
    const dlog = path.join(DATA, 'daemon.log');
    if (fs.existsSync(dlog)) console.error('--- daemon.log tail ---\n' + fs.readFileSync(dlog, 'utf8').slice(-3000));
    const st = await api('GET', '/v1/debug/state');
    console.error('--- debug state ---\n' + JSON.stringify(st.data).slice(0, 1200));
  } catch (e2) { /* ignore */ }
  try { await stopDaemon(); } catch (e3) { /* ignore */ }
  process.exit(1);
});
