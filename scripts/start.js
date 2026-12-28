#!/usr/bin/env node
'use strict';

/** 启动总机（如果已在运行则直接汇报状态）。 */

const { loadConfig } = require('../lib/config');
const { ensureDaemon, readRuntime } = require('../lib/client');

(async () => {
  const cfg = loadConfig();
  try {
    const rt = await ensureDaemon(cfg);
    const cur = readRuntime(cfg);
    console.log(`总机已运行: http://${cfg.host}:${rt.port} pid=${rt.pid} version=${rt.version} startedAt=${rt.startedAt}`);
    if (cur && cur.token !== rt.token) console.log('（运行时 token 已变化，MCP/Hook 会自动读取最新 data/daemon.json）');
  } catch (e) {
    console.error('启动失败:', e.message);
    console.error(`可查看日志: ${cfg.logPath}`);
    process.exit(1);
  }
})();
