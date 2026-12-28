#!/usr/bin/env node
'use strict';

/**
 * 测试用 mock 唤醒器：完全替代真实 grok / grok-app 子进程，不调用任何 LLM。
 * 通过环境变量 MOCK_DIR 指向的目录记录所有调用；用目录里的模式文件切换行为：
 *   mode_hang            挂起不响应（测 kill 超时）
 *   mode_grandchild      立刻退出但留一个继承 stdio 管道的孙进程（测 exit+兜底收尾、不等 close）
 *   mode_cli_mismatch    CLI 返回别的 sessionId（测 D6 严格校验）
 *   mode_desktop_noisy   桌面 --session-send 在 JSON 前混入日志（测 S2 宽松解析）
 *   mode_desktop_fail    桌面 --session-send 返回 ok:false（测失败回收）
 * env: MOCK_DIR（必填）
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const mockDir = process.env.MOCK_DIR || path.join(path.dirname(process.argv[1] || __filename), '..', 'tmp', 'mock');
try { fs.mkdirSync(mockDir, { recursive: true }); } catch (e) { /* ignore */ }
const flag = (name) => fs.existsSync(path.join(mockDir, name));
const args = process.argv.slice(2);

function record() {
  try {
    fs.appendFileSync(path.join(mockDir, 'calls.jsonl'), JSON.stringify({ at: new Date().toISOString(), pid: process.pid, argv: args }) + '\n');
  } catch (e) { /* ignore */ }
}
record();

if (flag('mode_hang')) {
  // 挂起等待被 daemon kill
  setInterval(() => {}, 1000);
  return;
}

if (flag('mode_grandchild')) {
  // 留一个继承 stdout/stderr 的孙进程一段时间：daemon 只靠 'close' 收尾就会一直卡住
  try {
    const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 1800)'], { stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true });
    if (c.unref) c.unref();
  } catch (e) { /* ignore */ }
  setTimeout(() => process.exit(0), 30);
  return;
}

function argValue(name) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : '';
}

if (args[0] === '--session-send') {
  const deskId = args[1] || '';
  if (flag('mode_desktop_fail')) {
    process.stdout.write(JSON.stringify({ ok: false, status: 'error', sessionId: deskId, message: 'mock: session busy rejected' }) + '\n');
    process.exitCode = 1;
  } else if (flag('mode_desktop_queued')) {
    // 真实 grok-app 忙态返回（S1 实测形态）
    const prompt = argValue('--prompt');
    process.stdout.write(JSON.stringify({
      ok: true,
      status: 'queued',
      sessionId: deskId,
      message: 'queued until the current turn ends',
      queueItemId: 'q-mock-1',
      queuedPrompt: prompt
    }) + '\n');
  } else {
    if (flag('mode_desktop_noisy')) {
      process.stdout.write('[info] some log line\nwarning: unrelated chatter before json\n');
    }
    process.stdout.write(JSON.stringify({ ok: true, status: 'turn_started', sessionId: deskId }) + '\n');
  }
  process.exit();
}

// CLI: grok -p <card> -r <sessionId> --output-format json ...
const sid = argValue('-r');
if (flag('mode_cli_mismatch')) {
  const other = '00000000-0000-4000-8000-000000000000';
  process.stdout.write(JSON.stringify({ text: '', stopReason: 'end_turn', sessionId: other, session_id: other, type: 'result', subtype: 'success', is_error: false, result: '' }) + '\n');
  process.exit();
}
process.stdout.write(JSON.stringify({ text: 'mock-ok', stopReason: 'end_turn', sessionId: sid, session_id: sid, type: 'result', subtype: 'success', is_error: false, result: 'mock-ok' }) + '\n');
process.exit();
