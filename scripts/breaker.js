#!/usr/bin/env node
'use strict';

/**
 * 熔断器管理：
 *   node scripts/breaker.js list
 *   node scripts/breaker.js resume <别名|session_id|pair_key|all>
 */

const { loadConfig } = require('../lib/config');
const { api } = require('../lib/client');

async function main() {
  const cfg = loadConfig();
  const cmd = process.argv[2] || 'list';
  if (cmd === 'list') {
    const st = await api(cfg, 'GET', '/v1/debug/state');
    if (st.status !== 200) { console.error(st.data); process.exit(1); }
    const rows = st.data.pairs.filter((p) => p.paused || p.auto_rounds > 0 || p.total_auto_rounds > 0);
    if (!rows.length) { console.log('没有正在计数或暂停的会话对'); return; }
    for (const p of rows) {
      const cool = p.cooldown_until ? `  cooldown_until=${p.cooldown_until}` : '';
      const total = p.total_auto_rounds !== undefined ? `  total=${p.total_auto_rounds}/${p.hard_limit}` : '';
      console.log(`${p.pair_key}  rounds=${p.auto_rounds}/${p.limit}${total}  paused=${p.paused}  hard=${!!p.hard_paused}  by_limit=${p.paused_by_limit}${cool}  sessions=${p.sessions.join(' , ')}`);
    }
    return;
  }
  if (cmd === 'resume') {
    const target = process.argv[3];
    if (!target) { console.error('用法: node scripts/breaker.js resume <别名|session_id|pair_key|all>'); process.exit(1); }
    const r = await api(cfg, 'POST', '/v1/breaker/resume', { target });
    console.log(JSON.stringify(r.data, null, 2));
    if (r.status >= 400) process.exit(1);
    return;
  }
  console.error('未知子命令:', cmd);
  process.exit(1);
}

main().catch((e) => { console.error(e.message); process.exit(1); });
