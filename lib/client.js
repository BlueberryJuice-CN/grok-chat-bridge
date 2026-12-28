'use strict';

/** 总机 HTTP 客户端 + 冷启动拉起（供 MCP / 脚本 / 测试使用）。 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

function readRuntime(cfg) {
  try {
    const rt = JSON.parse(fs.readFileSync(cfg.runtimePath, 'utf8'));
    if (rt && rt.port && rt.token) return rt;
  } catch (e) { /* ignore */ }
  return null;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function httpJson(port, method, pathname, { token, body, timeoutMs } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs || 15000);
  try {
    const headers = { 'accept': 'application/json' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (token) headers['x-bridge-token'] = token;
    const res = await fetch(`http://127.0.0.1:${port}${pathname}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (e) { data = { raw: text }; }
    return { status: res.status, data };
  } finally {
    clearTimeout(timer);
  }
}

async function isUp(cfg) {
  const rt = readRuntime(cfg);
  if (!rt) return null;
  try {
    const r = await httpJson(rt.port, 'GET', '/v1/health', { token: rt.token, timeoutMs: 1500 });
    if (r.status === 200 && r.data && r.data.ok) return rt;
  } catch (e) { /* ignore */ }
  return null;
}

async function ensureDaemon(cfg, { waitMs = 8000 } = {}) {
  let rt = await isUp(cfg);
  if (rt) return rt;
  const serverPath = path.join(cfg.root, 'daemon', 'server.js');
  const child = spawn(cfg.nodeBin || process.execPath, [serverPath], {
    cwd: cfg.root,
    env: process.env,
    detached: true,
    stdio: 'ignore',
    windowsHide: true
  });
  child.unref();
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    await sleep(120);
    rt = await isUp(cfg);
    if (rt) return rt;
  }
  throw new Error('总机 daemon 未能在限定时间内启动，请运行 scripts/start.js 查看原因');
}

/** 可安全重放（幂等）的非 GET 路径。 /v1/send 只有在带 idempotency_key 时才允许超时后重试。 */
const SAFE_POST_PATHS = new Set(['/v1/sessions/register', '/v1/sessions/claim-alias', '/v1/breaker/resume', '/v1/admin/shutdown']);

/**
 * 调用总机 API。
 *  - 连接被拒（ECONNREFUSED，请求根本没到达服务端）：任何方法都可拉起总机重试一次；
 *  - 超时/连接中断：只有幂等请求（GET、带 idempotency_key 的 /v1/send、SAFE_POST_PATHS）才自动重试，
 *    其它非幂等 POST 直接抛出，交给调用方决定，防止重复入队。
 * 返回 { status, data }；HTTP 非 2xx 由调用方决定是否抛错。
 */
async function api(cfg, method, pathname, body, opts = {}) {
  let rt = readRuntime(cfg);
  if (!rt) rt = await ensureDaemon(cfg);
  const doCall = async (r) => httpJson(r.port, method, pathname, { token: r.token, body, timeoutMs: opts.timeoutMs });
  const explicitRetry = opts.retry === true;
  const hasIdemKey = !!(body && typeof body === 'object' && body.idempotency_key);
  try {
    let res = await doCall(rt);
    if (res.status === 401) {
      // token 轮换（总机重启）：请求在鉴权阶段被拒，未执行；重新读运行时文件重试一次。
      // 这次重试若再失败，交给下面 catch 按幂等规则处理（不会对非幂等 POST 做第三次重试）。
      const rt2 = readRuntime(cfg);
      if (rt2 && rt2.token !== rt.token) res = await doCall(rt2);
    }
    return res;
  } catch (e) {
    const refused = !!(e && e.cause && e.cause.code === 'ECONNREFUSED');
    const safe = method === 'GET' || explicitRetry || hasIdemKey || SAFE_POST_PATHS.has(pathname);
    if (refused || safe) {
      const rt2 = await ensureDaemon(cfg);
      return doCall(rt2);
    }
    throw new Error(`总机请求失败（未自动重试非幂等请求 ${method} ${pathname}）: ${e && e.message ? e.message : e}`);
  }
}

module.exports = { readRuntime, httpJson, isUp, ensureDaemon, api };
