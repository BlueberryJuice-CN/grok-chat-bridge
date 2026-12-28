'use strict';

/**
 * 防死循环双层熔断器：
 *  - 软冷却（可选，breakerCooldownMs > 0 且 breakerHardLimit > breakerLimit 时）：
 *    同一对会话连续自动互聊满 breakerLimit 条投递后暂歇 breakerCooldownMs，到点自动清零 auto_rounds 并放行
 *    （保留 total_auto_rounds 累计计数）。
 *  - 硬熔断：无人插话累计达到 effectiveHardLimit（breakerHardLimit 或 breakerLimit）后彻底暂停，
 *    必须由人工插话或 breaker resume 放行并清零全部计数。
 * 被暂停的后续消息状态记为 paused_by_limit，放行后释放回队列。
 */

function pairKey(a, b) {
  return [String(a), String(b)].sort().join('|');
}

function effectiveHardLimit(cfg) {
  const soft = Math.max(1, Number(cfg && cfg.breakerLimit) || 8);
  const cooldownMs = Math.max(0, Number(cfg && cfg.breakerCooldownMs) || 0);
  const hard = Math.max(0, Number(cfg && cfg.breakerHardLimit) || 0);
  if (cooldownMs > 0 && hard > soft) return hard;
  return soft;
}

function getPair(state, a, b) {
  const key = pairKey(a, b);
  let p = state.pairs[key];
  if (!p) {
    p = {
      pair_key: key,
      sessions: [String(a), String(b)].sort(),
      auto_rounds: 0,
      total_auto_rounds: 0,
      paused: false,
      paused_by_limit: false,
      hard_paused: false,
      paused_at: null,
      cooldown_until: null,
      cooldown_count: 0,
      updated_at: new Date().toISOString()
    };
    state.pairs[key] = p;
  } else {
    // 兼容旧 state.json 持久化对象
    if (p.total_auto_rounds === undefined) p.total_auto_rounds = p.auto_rounds || 0;
    if (p.cooldown_until === undefined) p.cooldown_until = null;
    if (p.cooldown_count === undefined) p.cooldown_count = 0;
    if (p.hard_paused === undefined) p.hard_paused = !!(p.paused && !p.cooldown_until);
  }
  return p;
}

function findPair(state, a, b) {
  return state.pairs[pairKey(a, b)] || null;
}

function isPaused(state, a, b) {
  const p = findPair(state, a, b);
  return !!(p && p.paused);
}

function isSoftCooldown(state, a, b) {
  const p = findPair(state, a, b);
  return !!(p && p.paused && !p.hard_paused && p.cooldown_until);
}

/**
 * 一条消息成功投递给目标后调用：同一对会话自动互聊计数 +1；
 * 到硬上限则硬暂停，否则若启用软冷却且到软上限则进入软冷却。
 */
function noteAutoDelivery(store, from, to) {
  const state = store.state;
  const p = getPair(state, from, to);
  const now = new Date().toISOString();
  p.auto_rounds = (p.auto_rounds || 0) + 1;
  p.total_auto_rounds = (p.total_auto_rounds || 0) + 1;
  p.last_from = from;
  p.last_to = to;
  p.updated_at = now;
  const softLimit = store.cfg.breakerLimit;
  const cooldownMs = store.cfg.breakerCooldownMs || 0;
  const hardLimit = effectiveHardLimit(store.cfg);
  if (!p.paused) {
    if (p.total_auto_rounds >= hardLimit || (cooldownMs <= 0 && p.auto_rounds >= softLimit)) {
      p.paused = true;
      p.paused_by_limit = true;
      p.hard_paused = true;
      p.paused_at = now;
      p.cooldown_until = null;
    } else if (cooldownMs > 0 && p.auto_rounds >= softLimit) {
      p.paused = true;
      p.paused_by_limit = true;
      p.hard_paused = false;
      p.paused_at = now;
      p.cooldown_until = new Date(Date.now() + cooldownMs).toISOString();
    }
  }
  return {
    pair: p,
    paused: p.paused,
    paused_by_limit: p.paused_by_limit,
    hard_paused: !!p.hard_paused,
    cooldown_until: p.cooldown_until || null
  };
}

/** 重置单个 pair 的全部计数与暂停/冷却状态。 */
function resetPair(p, reason) {
  const now = new Date().toISOString();
  p.auto_rounds = 0;
  p.total_auto_rounds = 0;
  p.paused = false;
  p.paused_by_limit = false;
  p.hard_paused = false;
  p.paused_at = null;
  p.cooldown_until = null;
  p.cooldown_count = 0;
  p.last_reset_at = now;
  p.last_reset_reason = reason || 'manual';
  p.updated_at = now;
}

/** 重置涉及该会话的所有 pair（人工插话或显式放行）。返回被重置的 pair 列表。 */
function resetPairsForSession(state, sessionId, reason) {
  const touched = [];
  for (const p of Object.values(state.pairs)) {
    if (!Array.isArray(p.sessions) || !p.sessions.includes(sessionId)) continue;
    if (p.auto_rounds || p.total_auto_rounds || p.paused || p.paused_by_limit) {
      const wasPaused = p.paused;
      resetPair(p, reason || 'manual');
      touched.push({ pair_key: p.pair_key, was_paused: wasPaused, other: p.sessions.find((x) => x !== sessionId) });
    }
  }
  return touched;
}

/** 软冷却到期：清零当前窗 auto_rounds（保留 total_auto_rounds）并释放该 pair 的暂停消息。 */
function releaseSoftCooldown(store, key) {
  const p = store.state.pairs[key];
  if (!p || !p.paused || p.hard_paused || !p.cooldown_until) {
    return { resumed: false, released: 0, pair: p || null };
  }
  const now = new Date().toISOString();
  p.auto_rounds = 0;
  p.paused = false;
  p.paused_by_limit = false;
  p.hard_paused = false;
  p.paused_at = null;
  p.cooldown_until = null;
  p.cooldown_count = (p.cooldown_count || 0) + 1;
  p.last_reset_at = now;
  p.last_reset_reason = 'cooldown_expired';
  p.updated_at = now;
  const released = releasePausedMessages(store, [key], []);
  return { resumed: true, released, pair: p };
}

/** 把因熔断暂停的消息放回队列（保持原创建时间顺序）。 */
function releasePausedMessages(store, pairKeys, sessionIds) {
  const keys = new Set(pairKeys || []);
  const sids = new Set(sessionIds || []);
  let released = 0;
  for (const m of store.messages) {
    if (m.status !== 'paused_by_limit' && m.status !== 'paused') continue;
    const k = pairKey(m.from, m.to);
    if (keys.has(k) || sids.has(m.from) || sids.has(m.to)) {
      m.status = 'queued';
      m.paused_reason = null;
      m.updated_at = new Date().toISOString();
      released++;
    }
  }
  return released;
}

module.exports = {
  pairKey,
  effectiveHardLimit,
  getPair,
  findPair,
  isPaused,
  isSoftCooldown,
  noteAutoDelivery,
  resetPair,
  resetPairsForSession,
  releaseSoftCooldown,
  releasePausedMessages
};
