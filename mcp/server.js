#!/usr/bin/env node
'use strict';

/**
 * 统一本地 MCP Server（stdio，JSON-RPC 2.0）
 * 5 个工具：bridge_list_sessions / bridge_claim_alias / bridge_send / bridge_wait_reply / bridge_inbox
 *
 * “当前会话”来源（按优先级）：
 *   1. 工具参数 session_id（可选，显式指定）
 *   2. 环境变量 BRIDGE_SESSION_ID
 *   3. Grok 注入给 MCP 子进程的 GROK_SESSION_ID
 * 客户端类型：环境变量 BRIDGE_CLIENT（如 antigravity），或 GROK_SESSION_ID 存在时视为 grok。
 *
 * 本进程不直接读写状态文件，只通过 127.0.0.1 总机 HTTP API 交互；总机没起来会自动拉起。
 */

const path = require('path');
const crypto = require('crypto');
const { loadConfig } = require('../lib/config');
const { api, ensureDaemon } = require('../lib/client');

const cfg = loadConfig();
const SELF_ID = process.env.BRIDGE_SESSION_ID || process.env.GROK_SESSION_ID || '';
const SELF_CLIENT = process.env.BRIDGE_CLIENT || (process.env.GROK_SESSION_ID ? 'grok' : 'other');

function logErr(...a) {
  try { process.stderr.write(`[grok-chat-bridge mcp] ${a.join(' ')}\n`); } catch (e) { /* ignore */ }
}

function selfId(args) {
  const id = (args && args.session_id) || SELF_ID;
  if (!id) {
    throw new Error('无法确定当前会话：请设置环境变量 BRIDGE_SESSION_ID（或由 Grok 注入 GROK_SESSION_ID），或在参数里传 session_id');
  }
  return String(id);
}

function asError(data) {
  if (data && data.error) {
    const extra = data.candidates ? ` 候选: ${JSON.stringify(data.candidates)}` : '';
    const msg = typeof data.error === 'string' ? data.error : JSON.stringify(data.error);
    const e = new Error(`${msg}${data.message ? ' — ' + data.message : ''}${extra}`);
    e.data = data;
    return e;
  }
  return null;
}

async function call(method, pathname, body, timeoutMs) {
  const res = await api(cfg, method, pathname, body, { timeoutMs });
  const err = asError(res.data);
  if (res.status >= 400) {
    if (err) throw err;
    throw new Error(`总机返回 HTTP ${res.status}`);
  }
  return res.data;
}

const TOOLS = [
  {
    name: 'bridge_list_sessions',
    description: '列出桥接会话。默认只返回 active 会话（不刷屏）；all=true 返回含 standby 在内的全部历史会话（会实时补扫 Grok 磁盘新会话）。cwd_filter 按工作目录子串过滤。',
    inputSchema: {
      type: 'object',
      properties: {
        all: { type: 'boolean', description: 'true=包含 standby 老会话' },
        cwd_filter: { type: 'string', description: '按 cwd 子串过滤（可选）' },
        session_id: { type: 'string', description: '可选：显式指定调用方会话 id' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'bridge_claim_alias',
    description: '为当前会话绑定/追加永久别名（不覆盖其他会话已有别名），并可设置 stage 标签或 active/standby 状态。别名已属别人时返回 alias_taken。',
    inputSchema: {
      type: 'object',
      properties: {
        alias: { type: 'string', description: '永久别名，如 worker:stage-1、researcher:alpha' },
        stage: { type: 'string', description: '当前关卡标签（可选）' },
        status: { type: 'string', enum: ['active', 'standby'], description: '切换 active/standby（可选）' },
        session_id: { type: 'string', description: '可选：显式指定调用方会话 id' }
      },
      required: ['alias'],
      additionalProperties: false
    }
  },
  {
    name: 'bridge_send',
    description: '把增量短消息 + 本地黑板文件指针投递给目标会话（别名或精确 session_id）。总机负责事件驱动唤醒：目标忙则入队等 Stop Hook 秒接，空闲则立即唤醒；同一消息原子认领只投递一次。目标为 standby 时只有精确点名别名/ID 或显式 wake_standby=true 才会唤醒。同一对会话连续自动互聊满 8 轮会被熔断暂停。回复对方某条消息时建议显式传 reply_to=<对方消息 id>（卡片开头 msg= 后的那串）；相对 files 路径按本 MCP 进程的 cwd 解析。',
    inputSchema: {
      type: 'object',
      properties: {
        to: { type: 'string', description: '目标别名（如 worker:stage-1、researcher:alpha）或精确 session_id' },
        text: { type: 'string', description: '增量短消息正文（不要复述大段历史）' },
        stage: { type: 'string', description: '关卡标签（可选）' },
        files: { type: 'array', items: { type: 'string' }, description: '本地文件路径列表（相对路径按发送方 cwd 解析），只传指针' },
        require_reply: { type: 'boolean', description: '要求对方处理完后回复' },
        wake_standby: { type: 'boolean', description: '允许模糊匹配/唤醒 standby 老会话' },
        reply_to: { type: 'string', description: '可选：显式回复哪条消息（对方发来的 msg id，卡片开头 msg= 后面那串）；不传才走自动串联' },
        session_id: { type: 'string', description: '可选：显式指定调用方会话 id' }
      },
      required: ['to', 'text'],
      additionalProperties: false
    }
  },
  {
    name: 'bridge_wait_reply',
    description: '本地 HTTP 长连接事件等待回执：阻塞等待 msg_id 收到对方回复（非轮询）。Grok 与 Antigravity 等任意 MCP 客户端都可调用；调用方在等待时对方回复会通过 waiter 快路径直接送达并立即返回。超时返回 timed_out=true 及当前投递状态；熔断/失败会提前返回。默认等待 60 秒，最长 600 秒。',
    inputSchema: {
      type: 'object',
      properties: {
        msg_id: { type: 'string', description: 'bridge_send 返回的 message_id' },
        timeout_s: { type: 'number', description: '最长等待秒数（默认 60，最大 600）' },
        session_id: { type: 'string', description: '可选：显式指定调用方会话 id' }
      },
      required: ['msg_id'],
      additionalProperties: false
    }
  },
  {
    name: 'bridge_inbox',
    description: '兜底查看当前会话的收件箱与熔断状态（未读信、排队数、暂停的会话对）。Antigravity 等桌面原生会话没有主动推送时用它取信；unread_only=true 只返回未读。',
    inputSchema: {
      type: 'object',
      properties: {
        unread_only: { type: 'boolean', description: '只返回未读消息' },
        session_id: { type: 'string', description: '可选：显式指定调用方会话 id' }
      },
      additionalProperties: false
    }
  }
];

async function execute(name, args) {
  args = args || {};
  if (name === 'bridge_list_sessions') {
    const qs = new URLSearchParams();
    if (args.all) qs.set('all', 'true');
    if (args.cwd_filter) qs.set('cwd_filter', String(args.cwd_filter));
    return call('GET', '/v1/sessions' + (qs.toString() ? '?' + qs.toString() : ''));
  }
  if (name === 'bridge_claim_alias') {
    const sid = selfId(args);
    return call('POST', '/v1/sessions/claim-alias', {
      session_id: sid,
      client: SELF_CLIENT,
      alias: args.alias,
      stage: args.stage,
      status: args.status
    });
  }
  if (name === 'bridge_send') {
    const sid = selfId(args);
    // 幂等键：总机在超时/连接中断后重试同一次 bridge_send 时不会重复入队
    return call('POST', '/v1/send', {
      from: sid,
      from_client: SELF_CLIENT,
      cwd: process.cwd(),
      idempotency_key: crypto.randomUUID(),
      to: args.to,
      text: args.text,
      stage: args.stage,
      files: args.files,
      require_reply: args.require_reply,
      wake_standby: args.wake_standby,
      reply_to: args.reply_to
    });
  }
  if (name === 'bridge_wait_reply') {
    selfId(args);
    const waitS = Math.min(cfg.maxWaitTimeoutS, Math.max(1, Number(args.timeout_s) || cfg.defaultWaitTimeoutS));
    return call('POST', '/v1/wait-reply', { msg_id: args.msg_id, timeout_s: waitS }, (waitS + 15) * 1000);
  }
  if (name === 'bridge_inbox') {
    const sid = selfId(args);
    const qs = new URLSearchParams();
    qs.set('session_id', sid);
    qs.set('client', SELF_CLIENT);
    qs.set('cwd', process.cwd());
    if (args.unread_only) qs.set('unread_only', 'true');
    return call('GET', '/v1/inbox?' + qs.toString());
  }
  throw new Error(`未知工具: ${name}`);
}

/* ------------------------- MCP / JSON-RPC 传输 ------------------------- */

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch (e) {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      continue;
    }
    handleMessage(msg);
  }
});
process.stdin.on('end', () => { setTimeout(() => process.exit(0), 200).unref(); });

function send(obj) {
  try { process.stdout.write(JSON.stringify(obj) + '\n'); } catch (e) { /* ignore */ }
}

function reply(id, result) { send({ jsonrpc: '2.0', id, result }); }
function replyError(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  send({ jsonrpc: '2.0', id, error });
}

function handleMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;
  if (method === 'initialize') {
    const protocolVersion = (params && params.protocolVersion) || '2024-11-05';
    reply(id, {
      protocolVersion,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'grok-chat-bridge', version: '1.0.0' },
      instructions: '本地跨会话/跨应用消息桥。用 bridge_* 工具列会话、绑别名、发短消息（带 stage 和文件指针）、长连接等回复、兜底查收件箱。'
    });
    return;
  }
  if (method === 'notifications/initialized' || method === 'initialized' || method === 'notifications/cancelled') return;
  if (method === 'ping') { reply(id, {}); return; }
  if (method === 'tools/list') { reply(id, { tools: TOOLS }); return; }
  if (method === 'tools/call') {
    const name = params && params.name;
    const args = (params && params.arguments) || {};
    Promise.resolve()
      .then(() => execute(name, args))
      .then((result) => {
        reply(id, { content: [{ type: 'text', text: JSON.stringify(result) }], isError: false });
      })
      .catch((e) => {
        logErr('tool error', name, e && e.message);
        const payload = e && e.data ? e.data : { error: e && e.message ? e.message : String(e) };
        reply(id, { content: [{ type: 'text', text: JSON.stringify(payload) }], isError: true });
      });
    return;
  }
  if (id !== undefined) replyError(id, -32601, `Method not found: ${method}`);
}

// 启动时后台确保总机在线，并登记当前会话（失败不影响 MCP 服务本身）
(async () => {
  try {
    if (SELF_ID) {
      await ensureDaemon(cfg);
      await call('POST', '/v1/sessions/register', {
        session_id: SELF_ID,
        client: SELF_CLIENT,
        cwd: process.cwd(),
        status: 'active',
        source: 'mcp_start'
      }, 5000);
    } else {
      await ensureDaemon(cfg);
    }
  } catch (e) {
    logErr('daemon ensure failed:', e && e.message);
  }
})();
