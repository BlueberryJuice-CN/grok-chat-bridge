'use strict';

/**
 * 经本机 Agent HUD 官方 MCP stdio 接口查询与投递「已打开且空闲」的 Codex 桌面窗口。
 * 严格约束：
 *  - 绝不向「未打开、需 Agent HUD 打开对话」的 Codex 会话发信（绝不新开 Codex）。
 *  - 不依赖 BRIDGE_SESSION_ID 是否为 codex-main，支持按精确 ID / cwd+project / 名称打分匹配任意 Codex 会话。
 *  - 不碰任何 Antigravity Language Server 接口。
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { grokChildEnv, detectCodexBin, detectAgentHudBin, isFile } = require('../lib/config');

function resolveHudCommand(cfg) {
  if (cfg && Array.isArray(cfg.agentHudRunner) && cfg.agentHudRunner.length) {
    return { exe: cfg.agentHudRunner[0], args: cfg.agentHudRunner.slice(1) };
  }
  if (cfg && cfg.agentHudBin && isFile(cfg.agentHudBin)) {
    return { exe: cfg.agentHudBin, args: ['--mcp'] };
  }
  if (cfg && cfg.disableGrokDetection !== true) {
    const now = Date.now();
    if (!cfg._lastHudRedetectAt || now - cfg._lastHudRedetectAt >= 60000) {
      cfg._lastHudRedetectAt = now;
      const detected = detectAgentHudBin();
      if (detected && isFile(detected)) {
        cfg.agentHudBin = detected;
        return { exe: detected, args: ['--mcp'] };
      }
    }
  }
  return null;
}

function parseToolContent(result) {
  const txt = result && Array.isArray(result.content) && result.content[0] && typeof result.content[0].text === 'string'
    ? result.content[0].text
    : '';
  if (!txt) return result || {};
  try {
    return JSON.parse(txt);
  } catch (e) {
    return { raw: txt };
  }
}

function callHudMcp(cfg, toolCalls, timeoutMs = 12000) {
  const cmd = resolveHudCommand(cfg);
  if (!cmd) return Promise.reject(new Error('agent_hud_not_configured'));
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(cmd.exe, cmd.args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true
      });
    } catch (e) {
      return reject(e);
    }

    let settled = false;
    let buf = '';
    let stderr = '';
    const results = new Map();
    const pendingIds = new Set();
    let timer = null;

    const cleanup = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      try { if (child.stdin && !child.stdin.destroyed) child.stdin.end(); } catch (e) { /* ignore */ }
      try { if (child.exitCode === null) child.kill(); } catch (e) { /* ignore */ }
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const succeed = (out) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(out);
    };

    timer = setTimeout(() => {
      fail(new Error(`agent_hud_mcp_timeout after ${timeoutMs}ms${stderr ? ': ' + stderr.slice(0, 200) : ''}`));
    }, timeoutMs);
    if (timer.unref) timer.unref();

    child.on('error', (e) => fail(new Error(`agent_hud_spawn_error: ${e.message}`)));
    child.on('exit', (code) => {
      if (!settled) fail(new Error(`agent_hud_exited_early code=${code}${stderr ? ': ' + stderr.slice(0, 200) : ''}`));
    });
    if (child.stderr) {
      child.stderr.on('data', (d) => {
        if (stderr.length < 4096) stderr += d.toString('utf8');
      });
    }
    if (child.stdout) {
      child.stdout.on('data', (d) => {
        buf += d.toString('utf8');
        const lines = buf.split(/\r?\n/);
        buf = lines.pop();
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          let msg;
          try { msg = JSON.parse(trimmed); } catch (e) { continue; }
          if (msg.id === 1) {
            if (msg.error) return fail(new Error(`agent_hud_init_error: ${msg.error.message || JSON.stringify(msg.error)}`));
            try {
              child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
              toolCalls.forEach((tc, idx) => {
                const rid = 2 + idx;
                pendingIds.add(rid);
                child.stdin.write(JSON.stringify({
                  jsonrpc: '2.0',
                  id: rid,
                  method: 'tools/call',
                  params: { name: tc.name, arguments: tc.arguments || {} }
                }) + '\n');
              });
              if (pendingIds.size === 0) succeed([]);
            } catch (e) {
              fail(e);
            }
          } else if (pendingIds.has(msg.id)) {
            pendingIds.delete(msg.id);
            if (msg.error) {
              return fail(new Error(`agent_hud_tool_error: ${msg.error.message || JSON.stringify(msg.error)}`));
            }
            results.set(msg.id, parseToolContent(msg.result));
            if (pendingIds.size === 0) {
              const out = toolCalls.map((_, idx) => results.get(2 + idx));
              succeed(out);
            }
          }
        }
      });
    }

    try {
      child.stdin.write(JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'grok-chat-bridge', version: '1.1.0' }
        }
      }) + '\n');
    } catch (e) {
      fail(e);
    }
  });
}

async function listHudSessions(cfg, timeoutMs = 10000) {
  const [res] = await callHudMcp(cfg, [{ name: 'list_sessions', arguments: {} }], timeoutMs);
  return res || { sessions: [] };
}

async function sendHudMessage(cfg, to, text, timeoutMs = 15000) {
  const [res] = await callHudMcp(cfg, [{
    name: 'send_message',
    arguments: {
      to: String(to),
      text: String(text),
      delivery: 'queue',
      require_reply: false
    }
  }], timeoutMs);
  return res || {};
}

function normPath(p) {
  if (!p) return '';
  let s = path.resolve(String(p)).replace(/[\\/]+$/, '');
  if (process.platform === 'win32') s = s.toLowerCase();
  return s;
}

/** 仅认可已在 Agent HUD 中明确可达的窗口；codex 绝不触发新开/打开对话；antigravity 原生桌面(reachable:null)绝不侵入。 */
function isOpenHudWindow(hs, expectedClient) {
  if (!hs || hs.client !== expectedClient) return false;
  if (hs.reachable !== true) return false;
  if (expectedClient === 'codex') {
    const reason = String(hs.reason || '');
    if (/会在.*打开|will open|not open/i.test(reason)) return false;
  }
  return true;
}

function isOpenCodexWindow(hs) {
  return isOpenHudWindow(hs, 'codex');
}

function extractTokens(target) {
  const raw = [];
  if (target.session_id) raw.push(String(target.session_id));
  if (Array.isArray(target.aliases)) raw.push(...target.aliases.map(String));
  if (target.title) raw.push(String(target.title));
  const stop = new Set(['codex', 'main', 'gpt', 'session', 'chat', 'bridge', 'default']);
  const tokens = new Set();
  for (const s of raw) {
    const lower = s.toLowerCase();
    if (lower.length >= 3 && !stop.has(lower)) tokens.add(lower);
    const parts = lower.split(/[^a-z0-9.\u4e00-\u9fa5]+/i).filter(Boolean);
    for (const part of parts) {
      if (part.length >= 3 && !stop.has(part)) tokens.add(part);
    }
  }
  return Array.from(tokens);
}

function scoreMatch(target, hs) {
  const hayTitle = String(hs.title || '').toLowerCase();
  const hayModel = String(hs.model || '').toLowerCase();
  const hay = `${hayTitle} ${hayModel}`;
  let score = 0;
  for (const tok of extractTokens(target)) {
    const tokNorm = tok.replace(/[.\-_]/g, '');
    if (hayModel && (hayModel === tok || hayModel.replace(/[.\-_]/g, '') === tokNorm)) {
      score += 10;
    } else if (hayTitle.includes(tok)) {
      score += 6;
    } else if (tokNorm.length >= 4 && hay.replace(/[.\-_]/g, '').includes(tokNorm)) {
      score += 5;
    }
  }
  return score;
}

function pickUniqueByScore(target, candidates) {
  let best = null;
  let bestScore = 0;
  let tied = false;
  for (const hs of candidates) {
    const sc = scoreMatch(target, hs);
    if (sc > bestScore) {
      best = hs;
      bestScore = sc;
      tied = false;
    } else if (sc > 0 && sc === bestScore) {
      tied = true;
    }
  }
  if (best && bestScore > 0 && !tied) return best;
  return null;
}

function matchOpenHudSession(target, hudSessions, expectedClient) {
  const clientKind = expectedClient || 'codex';
  const open = (Array.isArray(hudSessions) ? hudSessions : []).filter((hs) => isOpenHudWindow(hs, clientKind));
  if (!open.length) {
    return {
      ok: false,
      reason: clientKind === 'antigravity' ? 'no_reachable_antigravity_window' : 'no_open_codex_window'
    };
  }

  // 规则 1：显式 hud_session_id 或精确 session_id
  if (target.hud_session_id) {
    const hit = open.find((hs) => hs.id === target.hud_session_id);
    if (hit) return { ok: true, session: hit, matched_by: 'hud_session_id' };
  }
  const exact = open.find((hs) => hs.id === target.session_id);
  if (exact) return { ok: true, session: exact, matched_by: 'exact_id' };

  // 规则 2：按 cwd 匹配 project
  const tCwd = normPath(target.cwd);
  if (tCwd) {
    const sameProj = open.filter((hs) => hs.project && normPath(hs.project) === tCwd);
    if (sameProj.length === 1) return { ok: true, session: sameProj[0], matched_by: 'cwd_project' };
    if (sameProj.length > 1) {
      const picked = pickUniqueByScore(target, sameProj);
      if (picked) return { ok: true, session: picked, matched_by: 'cwd_and_name' };
      return { ok: false, reason: `ambiguous_${clientKind}_window`, candidates: sameProj.map((s) => s.id) };
    }
  }

  // 规则 3：无项目匹配时先按名称唯一命中；再回退默认单开窗
  const picked = pickUniqueByScore(target, open);
  if (picked) return { ok: true, session: picked, matched_by: 'name' };
  if (open.length === 1 && (target.session_id === 'codex-main' || target.session_id === 'antigravity-main')) {
    return { ok: true, session: open[0], matched_by: 'single_open_default' };
  }
  return { ok: false, reason: `no_matching_${clientKind}_window` };
}

function matchOpenCodexSession(target, hudSessions) {
  return matchOpenHudSession(target, hudSessions, 'codex');
}

function resolveCodexCommand(cfg, threadId, text, cwd) {
  if (cfg && Array.isArray(cfg.codexRunner) && cfg.codexRunner.length) {
    return {
      exe: cfg.codexRunner[0],
      args: cfg.codexRunner.slice(1).concat(['queue', '--thread', String(threadId), '--message', String(text), '--resume'])
    };
  }
  let codexBin = cfg && cfg.codexBin ? cfg.codexBin : '';
  if ((!codexBin || !isFile(codexBin)) && cfg && cfg.disableGrokDetection !== true) {
    const detected = detectCodexBin();
    if (detected && isFile(detected)) {
      cfg.codexBin = detected;
      codexBin = detected;
    }
  }
  if (codexBin && isFile(codexBin)) {
    const args = ['queue', '--thread', String(threadId), '--message', String(text), '--resume'];
    if (cwd && fs.existsSync(cwd)) args.push('-C', String(cwd));
    return { exe: codexBin, args };
  }
  return null;
}

function queueCodexMessage(cfg, threadId, text, cwd, timeoutMs = 30000) {
  const cmd = resolveCodexCommand(cfg, threadId, text, cwd);
  if (!cmd) return Promise.resolve({ ok: false, error: 'codex_bin_not_configured' });
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd.exe, cmd.args, {
        cwd: (cwd && fs.existsSync(cwd)) ? cwd : (cfg && cfg.root ? cfg.root : process.cwd()),
        env: grokChildEnv(cfg || {}),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      });
    } catch (e) {
      return resolve({ ok: false, error: 'codex_spawn_error: ' + e.message });
    }
    let settled = false;
    let stdout = '';
    let stderr = '';
    let timer = null;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      if (timer) { clearTimeout(timer); timer = null; }
      resolve(res);
    };
    timer = setTimeout(() => {
      try { if (child.exitCode === null) child.kill(); } catch (e) { /* ignore */ }
      finish({ ok: false, error: `codex_queue_timeout after ${timeoutMs}ms` });
    }, timeoutMs);
    if (timer.unref) timer.unref();
    if (child.stdout) child.stdout.on('data', (d) => { if (stdout.length < 32768) stdout += d.toString('utf8'); });
    if (child.stderr) child.stderr.on('data', (d) => { if (stderr.length < 32768) stderr += d.toString('utf8'); });
    child.on('error', (e) => finish({ ok: false, error: 'codex_spawn_error: ' + e.message }));
    child.on('exit', (code) => {
      if (code === 0) {
        finish({ ok: true, stdout: stdout.trim(), stderr: stderr.trim() });
      } else {
        finish({ ok: false, code, error: (stderr || stdout || 'codex_queue_failed').trim().slice(0, 500) });
      }
    });
  });
}

module.exports = {
  resolveHudCommand,
  listHudSessions,
  sendHudMessage,
  resolveCodexCommand,
  queueCodexMessage,
  isOpenHudWindow,
  matchOpenHudSession,
  isOpenCodexWindow,
  matchOpenCodexSession
};
