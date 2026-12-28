'use strict';

/**
 * 只读扫描 Grok 磁盘会话并导入状态：
 *  - ~/.grok/sessions/**\/summary.json   （agentSessionId、cwd、标题、活跃时间）
 *  - <桌面数据目录>/sessions_index.json   （桌面 sessionId、显示标题、agentSessionId 映射、archived）
 *  - <桌面数据目录>/projects.json         （projectId -> 路径，兜底 cwd）
 *
 * 不修改这些文件，只读。
 *  - 老会话导入为 standby，永不删除其永久别名。
 *  - 已归档（archived）的桌面会话不导入/不参与唤醒。
 *  - 文件按 mtime 缓存解析结果；扫描结果按 scanTtlMs 节流，避免每次 Hook 都同步全量读盘。
 *  - 桌面索引里补全了 agentSessionId 映射时，把 grok-cli 自动升级为 grok-desktop。
 */

const fs = require('fs');
const path = require('path');

function readJsonSafe(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return fallback;
  }
}

/* 文件级 mtime 缓存：{ mtimeMs, size, data } */
const fileCache = new Map();
/* 合并扫描结果缓存 */
let scanCache = { key: '', at: 0, result: null };

function statKey(file) {
  try {
    const st = fs.statSync(file);
    return `${st.mtimeMs}:${st.size}`;
  } catch (e) {
    return '';
  }
}

function readJsonCached(file, fallback) {
  const key = statKey(file);
  if (!key) return fallback;
  const hit = fileCache.get(file);
  if (hit && hit.key === key) return hit.data;
  let data = fallback;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    data = fallback;
  }
  fileCache.set(file, { key, data });
  return data;
}

function listSummaryFiles(dir) {
  const out = [];
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch (e) {
      continue;
    }
    for (const ent of entries) {
      const p = path.join(cur, ent.name);
      if (ent.isDirectory()) stack.push(p);
      else if (ent.isFile() && ent.name === 'summary.json') out.push(p);
    }
  }
  return out;
}

function extractAlias(title) {
  if (!title) return '';
  const m = /【([^【】]{1,80})】/.exec(String(title));
  if (!m) return '';
  const a = m[1].trim();
  return a || '';
}

/** 磁盘扫描（纯只读）。返回合并后的会话列表 + 桌面映射。 */
function scanGrokDisk(cfg, { force = false } = {}) {
  const indexKey = statKey(cfg.desktopIndexPath) + '|' + statKey(cfg.desktopProjectsPath) + '|' + cfg.grokSessionsDir;
  const cacheKey = indexKey;
  const now = Date.now();
  if (!force && scanCache.result && scanCache.key === cacheKey) {
    // 即使 key 相同，也允许在一个很短的窗口内复用结果，避免连续 Hook 反复全量 walk
    const ttl = Number.isFinite(cfg.scanTtlMs) ? cfg.scanTtlMs : 1000;
    if (now - scanCache.at < ttl) return scanCache.result;
  }

  let index = readJsonCached(cfg.desktopIndexPath, []);
  if (!Array.isArray(index)) index = [];
  const projects = readJsonCached(cfg.desktopProjectsPath, []);
  const projectPath = new Map();
  if (Array.isArray(projects)) {
    for (const p of projects) {
      if (p && p.id && p.path) projectPath.set(p.id, p.path);
    }
  }
  const byAgent = new Map();
  for (const d of index) {
    if (!d || !d.id) continue;
    if (d.agentSessionId) {
      byAgent.set(String(d.agentSessionId), {
        desktop_id: String(d.id),
        title: d.title || '',
        updated_at: d.updatedAt || d.createdAt || '',
        project_id: d.projectId || '',
        archived: !!d.archived
      });
    }
  }

  const sessions = new Map();
  for (const file of listSummaryFiles(cfg.grokSessionsDir)) {
    const key = statKey(file);
    if (!key) continue;
    let cached = fileCache.get(file);
    let s;
    if (cached && cached.key === key) {
      s = cached.data;
    } else {
      s = readJsonSafe(file, null);
      fileCache.set(file, { key, data: s });
    }
    if (!s) continue;
    const info = s.info || {};
    const id = info.id || s.session_id || '';
    if (!id) continue;
    const cwd = info.cwd || s.cwd || '';
    const title = s.generated_title || s.session_summary || s.last_turn_summary || '';
    const updated = s.last_active_at || s.updated_at || s.created_at || '';
    sessions.set(String(id), {
      id: String(id),
      cwd,
      title,
      last_turn_summary: s.last_turn_summary || '',
      updated_at: updated,
      has_summary: true
    });
  }

  // 桌面索引里存在、但还没有 summary.json 的新会话也导入
  for (const [agentId, d] of byAgent) {
    if (sessions.has(agentId)) continue;
    sessions.set(agentId, {
      id: agentId,
      cwd: projectPath.get(d.project_id) || '',
      title: d.title || '',
      last_turn_summary: '',
      updated_at: d.updated_at || '',
      has_summary: false
    });
  }

  // 合并桌面映射
  for (const [agentId, d] of byAgent) {
    const s = sessions.get(agentId);
    if (!s) continue;
    s.desktop_session_id = d.desktop_id;
    s.desktop_title = d.title || '';
    s.archived = d.archived;
    if (d.title) s.title = d.title;
    if (!s.cwd) s.cwd = projectPath.get(d.project_id) || '';
    if (d.updated_at && String(d.updated_at) > String(s.updated_at)) s.updated_at = d.updated_at;
  }

  const result = { sessions: Array.from(sessions.values()), byAgent, scannedAt: new Date(now).toISOString() };
  scanCache = { key: cacheKey, at: now, result };
  return result;
}

function normalizeAliasKey(alias) {
  return String(alias || '').trim().toLowerCase();
}

/** 注册永久别名；被其他会话占用时返回冲突，不覆盖。 */
function registerAlias(state, alias, sessionId) {
  const raw = String(alias || '').trim().replace(/^【|】$/g, '').trim();
  if (!raw) return { ok: false, reason: 'empty' };
  if (raw.length > 80) return { ok: false, reason: 'too_long' };
  const key = normalizeAliasKey(raw);
  const existing = state.aliases[key];
  if (existing && existing.session_id !== sessionId) {
    return { ok: false, reason: 'taken', owner: existing.session_id, owner_alias: existing.alias };
  }
  state.aliases[key] = { alias: existing ? existing.alias : raw, session_id: sessionId };
  const s = state.sessions[sessionId];
  if (s) {
    if (!Array.isArray(s.aliases)) s.aliases = [];
    if (!s.aliases.some((a) => normalizeAliasKey(a) === key)) s.aliases.push(existing ? existing.alias : raw);
  }
  return { ok: true, alias: existing ? existing.alias : raw };
}

function removeAliasFromSession(state, alias, sessionId) {
  const key = normalizeAliasKey(alias);
  if (!state.aliases[key] || state.aliases[key].session_id !== sessionId) return false;
  delete state.aliases[key];
  const s = state.sessions[sessionId];
  if (s && Array.isArray(s.aliases)) s.aliases = s.aliases.filter((a) => normalizeAliasKey(a) !== key);
  return true;
}

function inferGrokClient(state, id, desktopByAgent) {
  const existing = state.sessions[id];
  if (existing && existing.desktop_session_id) return 'grok-desktop';
  if (desktopByAgent && desktopByAgent.has(id)) return 'grok-desktop';
  return 'grok-cli';
}

function newSessionRecord(id, fields) {
  const now = new Date().toISOString();
  return Object.assign({
    session_id: id,
    client: 'other',
    title: '',
    cwd: '',
    aliases: [],
    status: 'standby',
    stage: null,
    last_active_at: now,
    created_at: now,
    desktop_session_id: null,
    archived: false,
    busy: false,
    busy_since: null,
    busy_prompt_id: null,
    turn: null,
    awaiting_continuation: false,
    wake_in_flight: false,
    wake_token: null,
    source: 'manual'
  }, fields || {});
}

/**
 * 把磁盘扫描结果导入 store.state。幂等；不覆盖现有会话的 status / stage / aliases。
 * 返回本次新导入的会话数与扫描结果。
 * options: { force?: boolean, touchState?: boolean }
 */
function importDisk(store, options = {}) {
  const cfg = store.cfg;
  const state = store.state;
  const scan = scanGrokDisk(cfg, { force: !!options.force });
  let added = 0;
  let changed = false;
  const now = new Date().toISOString();

  for (const d of scan.sessions) {
    const id = d.id;
    let s = state.sessions[id];
    if (d.archived) {
      // 归档会话：不导入、不唤醒；已存在的标为 standby 并打 archived。
      // 用户显式放行（claim-alias active / UserPromptSubmit）过的不再被反复归档（revived）。
      if (s && !s.revived) {
        if (!s.archived) { s.archived = true; changed = true; }
        if (s.status !== 'standby') { s.status = 'standby'; changed = true; }
      }
      continue;
    }
    if (!s) {
      s = newSessionRecord(id, {
        client: d.desktop_session_id ? 'grok-desktop' : 'grok-cli',
        title: d.title || '',
        cwd: d.cwd || '',
        status: 'standby',
        last_active_at: d.updated_at || now,
        created_at: d.updated_at || now,
        desktop_session_id: d.desktop_session_id || null,
        archived: false,
        source: 'disk-import'
      });
      state.sessions[id] = s;
      added++;
      changed = true;
    } else {
      // 刷新元数据，不动 status / stage / aliases
      if (s.archived) { s.archived = false; changed = true; }
      if (d.desktop_session_id && s.desktop_session_id !== d.desktop_session_id) {
        s.desktop_session_id = d.desktop_session_id;
        changed = true;
      }
      if (s.desktop_session_id && (s.client === 'grok-cli' || s.client === 'grok')) {
        // 桌面索引补全映射后，自动升级为桌面会话，走 --session-send 保证 UI 刷新
        s.client = 'grok-desktop';
        changed = true;
      }
      if (d.title && s.title !== d.title) {
        s.title = d.title;
        changed = true;
      }
      if (d.cwd && s.cwd !== d.cwd) {
        s.cwd = d.cwd;
        changed = true;
      }
      if (d.updated_at && (!s.last_active_at || String(d.updated_at) > String(s.last_active_at))) {
        s.last_active_at = d.updated_at;
        changed = true;
      }
      if ((s.client === 'grok-desktop' || s.client === 'grok-cli') && s.source !== 'disk-import' && s.source !== 'manual') {
        // 保留 source，但确保 client 分类正确（见上面的升级逻辑）
      }
    }
    // 标题里的 【...】 作为默认永久别名（只追加，不顶掉别人已有的别名）
    const alias = extractAlias(d.title);
    if (alias && !state.aliases[normalizeAliasKey(alias)]) {
      const r = registerAlias(state, alias, id);
      if (r.ok) changed = true;
    }
  }

  if (changed && options.touchState !== false) store.saveState();
  return { added, scan };
}

/* ---------------- 会话活动时间（awaiting 看门狗用，只读） ---------------- */

const sessionDirCache = new Map();

function findSessionDir(base, sessionId) {
  const stack = [base];
  while (stack.length) {
    const cur = stack.pop();
    let ents;
    try { ents = fs.readdirSync(cur, { withFileTypes: true }); } catch (e) { continue; }
    for (const e of ents) {
      if (!e.isDirectory()) continue;
      const p = path.join(cur, e.name);
      if (e.name === sessionId) return p;
      stack.push(p);
    }
  }
  return null;
}

/** 指定会话目录里最新文件 mtime（ms）；找不到返回 0。用于看门狗判断“续写是否仍有活动”。 */
function sessionActivityMtime(cfg, sessionId) {
  let dir = sessionDirCache.get(sessionId);
  if (!dir || !fs.existsSync(dir)) {
    dir = findSessionDir(cfg.grokSessionsDir, sessionId);
    if (!dir) return 0;
    sessionDirCache.set(sessionId, dir);
  }
  let max = 0;
  try {
    for (const f of fs.readdirSync(dir)) {
      try {
        const st = fs.statSync(path.join(dir, f));
        if (st.isFile() && st.mtimeMs > max) max = st.mtimeMs;
      } catch (e) { /* ignore */ }
    }
  } catch (e) { /* ignore */ }
  return max;
}

module.exports = {
  scanGrokDisk,
  importDisk,
  registerAlias,
  removeAliasFromSession,
  extractAlias,
  normalizeAliasKey,
  inferGrokClient,
  newSessionRecord,
  readJsonSafe,
  sessionActivityMtime
};
