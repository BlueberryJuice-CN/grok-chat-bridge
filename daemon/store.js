'use strict';

/** 持久化：state.json（会话/别名/熔断对/运行状态）与 messages.json（消息）。原子写入，重启不丢。 */

const fs = require('fs');
const path = require('path');

const STATE_VERSION = 1;

function emptyState() {
  return {
    version: STATE_VERSION,
    sessions: {},
    aliases: {},   // lower(alias) -> { alias: 原始别名, session_id }
    pairs: {},     // pairKey -> { pair_key, sessions:[a,b], auto_rounds, paused, paused_by_limit, paused_at, updated_at, last_from, last_to }
    idempotency: {}, // key -> { msg_id, at }  (POST /v1/send 幂等键)
    updated_at: null
  };
}

/** 同步小睡（仅用于 rename 被占用时的极短重试） */
function sleepSync(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch (e) { /* ignore */ }
}

function atomicWrite(file, data) {
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmp, data, 'utf8');
  let lastErr = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (e) {
      lastErr = e;
      // Windows 上目标被其它进程短暂占用（EPERM/EBUSY/EACCES）时退避重试（S5）
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) break;
      sleepSync(15 * (attempt + 1));
    }
  }
  // 最后兜底：直接覆盖写（仍失败则抛出，由调用方回滚内存状态）
  try { fs.unlinkSync(tmp); } catch (e) { /* ignore */ }
  try {
    fs.writeFileSync(file, data, 'utf8');
  } catch (e) {
    throw lastErr || e;
  }
}

function loadStore(cfg) {
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  let state = emptyState();
  try {
    const raw = JSON.parse(fs.readFileSync(cfg.statePath, 'utf8'));
    state = Object.assign(emptyState(), raw);
    if (!state.sessions || typeof state.sessions !== 'object') state.sessions = {};
    if (!state.aliases || typeof state.aliases !== 'object') state.aliases = {};
    if (!state.pairs || typeof state.pairs !== 'object') state.pairs = {};
    if (!state.idempotency || typeof state.idempotency !== 'object') state.idempotency = {};
  } catch (e) {
    if (!e || e.code !== 'ENOENT') {
      // 损坏的状态文件先备份，再以空状态启动，避免总机直接起不来
      try {
        const bad = cfg.statePath + '.corrupt.' + Date.now() + '.bak';
        if (fs.existsSync(cfg.statePath)) fs.copyFileSync(cfg.statePath, bad);
      } catch (e2) { /* ignore */ }
      state = emptyState();
    }
  }
  let messages = [];
  try {
    const raw = JSON.parse(fs.readFileSync(cfg.messagesPath, 'utf8'));
    if (Array.isArray(raw)) messages = raw;
    else if (raw && Array.isArray(raw.messages)) messages = raw.messages;
  } catch (e) {
    if (!e || e.code !== 'ENOENT') {
      try {
        if (fs.existsSync(cfg.messagesPath)) fs.copyFileSync(cfg.messagesPath, cfg.messagesPath + '.corrupt.' + Date.now() + '.bak');
      } catch (e2) { /* ignore */ }
    }
    messages = [];
  }
  // 重建别名索引，保证 state.aliases 与 session.aliases 一致
  for (const [sid, s] of Object.entries(state.sessions)) {
    if (!Array.isArray(s.aliases)) s.aliases = [];
    for (const a of s.aliases) {
      const key = String(a).trim().toLowerCase();
      if (key && !state.aliases[key]) state.aliases[key] = { alias: a, session_id: sid };
    }
  }
  return {
    cfg,
    state,
    messages,
    saveState() {
      state.updated_at = new Date().toISOString();
      atomicWrite(cfg.statePath, JSON.stringify(state, null, 2));
    },
    saveMessages() {
      atomicWrite(cfg.messagesPath, JSON.stringify(messages, null, 2));
    },
    saveAll() {
      this.saveState();
      this.saveMessages();
    },
    findSession(id) {
      if (!id) return null;
      const key = String(id).trim();
      if (state.sessions[key]) return state.sessions[key];
      const lower = key.toLowerCase();
      for (const s of Object.values(state.sessions)) {
        if (s.session_id.toLowerCase() === lower) return s;
        if (s.desktop_session_id && s.desktop_session_id.toLowerCase() === lower) return s;
      }
      return null;
    },
    findMessage(id) {
      return messages.find((m) => m.id === id) || null;
    }
  };
}

module.exports = { loadStore, atomicWrite, STATE_VERSION };
