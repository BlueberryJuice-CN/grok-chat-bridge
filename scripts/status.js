#!/usr/bin/env node
'use strict';

/** 查看总机状态、会话统计、消息统计与熔断对。 */

const { loadConfig } = require('../lib/config');
const { api, readRuntime } = require('../lib/client');

(async () => {
  const cfg = loadConfig();
  try {
    const rt = readRuntime(cfg);
    if (!rt) { console.log('总机未运行（没有 data/daemon.json），先运行 node scripts/start.js'); process.exit(1); }
    const st = await api(cfg, 'GET', '/v1/debug/state');
    if (st.status !== 200) { console.log('总机不可用:', st.data); process.exit(1); }
    const d = st.data;
    console.log(`总机: http://${cfg.host}:${d.port} pid=${d.pid} version=${d.version}`);
    console.log(`会话: 共 ${d.sessions.total}（active ${d.sessions.active} / standby ${d.sessions.standby}）`);
    console.log(`消息: ${Object.entries(d.messages).map(([k, v]) => `${k}=${v}`).join(' ') || '(无)'}`);
    const paused = d.pairs.filter((p) => p.paused || p.auto_rounds > 0 || p.total_auto_rounds > 0);
    console.log(`熔断对(有计数或暂停): ${paused.length ? '' : '(无)'}`);
    for (const p of paused) {
      const cool = p.cooldown_until ? ` cooldown_until=${p.cooldown_until}` : '';
      const total = p.total_auto_rounds !== undefined ? ` total=${p.total_auto_rounds}/${p.hard_limit}` : '';
      console.log(`  - ${p.pair_key} rounds=${p.auto_rounds}/${p.limit}${total} paused=${p.paused} hard=${!!p.hard_paused} by_limit=${p.paused_by_limit}${cool}`);
    }
  } catch (e) {
    console.error('查询失败:', e.message);
    process.exit(1);
  }
})();
