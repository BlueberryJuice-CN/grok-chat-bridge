#!/usr/bin/env node
'use strict';

/** 停止总机（只停本项目的 daemon 进程，不碰任何其它应用）。 */

const { loadConfig } = require('../lib/config');
const { readRuntime, httpJson } = require('../lib/client');

(async () => {
  const cfg = loadConfig();
  const rt = readRuntime(cfg);
  if (!rt) {
    console.log('总机未运行（没有运行时文件）');
    return;
  }
  try {
    await httpJson(rt.port, 'POST', '/v1/admin/shutdown', { token: rt.token, body: {}, timeoutMs: 3000 });
  } catch (e) {
    console.error('通过 HTTP 关闭失败:', e.message);
  }
  // 等运行时文件被移除（最多 6 秒：关机要等唤醒子进程退出，最多 3 秒 + 收尾）
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    const cur = readRuntime(cfg);
    if (!cur || cur.pid !== rt.pid) {
      console.log(`总机已停止 (pid=${rt.pid})`);
      return;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  console.log(`已发送关闭请求，但 runtime 文件仍在 (pid=${rt.pid})；请查看 ${cfg.logPath}`);
})();
