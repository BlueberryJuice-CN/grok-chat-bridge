#!/usr/bin/env node
'use strict';

/**
 * 模拟 OpenAI Codex 官方 codex.exe queue --thread <id> --message <text> [--resume]（仅用于离线单测）。
 * 读取环境变量 MOCK_CODEX_DIR：
 *  - 若 fail.flag 存在：向 stderr 输出模拟错误并 exit 1
 *  - 否则追加记录到 queued.jsonl 并 exit 0
 */

const fs = require('fs');
const path = require('path');

const DIR = process.env.MOCK_CODEX_DIR || process.cwd();
const args = process.argv.slice(2);

if (fs.existsSync(path.join(DIR, 'fail.flag'))) {
  process.stderr.write('mock codex queue transient error\n');
  process.exit(1);
}

const getOpt = (flag) => {
  const idx = args.indexOf(flag);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : null;
};

const rec = {
  at: new Date().toISOString(),
  subcommand: args[0] || '',
  thread: getOpt('--thread'),
  message: getOpt('--message'),
  resume: args.includes('--resume'),
  cwd: getOpt('-C'),
  argv: args
};

fs.mkdirSync(DIR, { recursive: true });
fs.appendFileSync(path.join(DIR, 'queued.jsonl'), JSON.stringify(rec) + '\n');
process.stdout.write(JSON.stringify({ ok: true, thread: rec.thread }) + '\n');
process.exit(0);
