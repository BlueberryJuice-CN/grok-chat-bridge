#!/usr/bin/env node
'use strict';

/**
 * 一键回滚最近一次（或指定）备份：
 *   node scripts/rollback.js            # 回滚 data/backups 下最新的备份
 *   node scripts/rollback.js <备份目录>
 * 会恢复备份清单里的文件（registry.json / config.toml 等），并删除安装时新增的插件副本目录。
 */

const fs = require('fs');
const path = require('path');
const { loadConfig } = require('../lib/config');

const cfg = loadConfig();
const backupsRoot = path.join(cfg.dataDir, 'backups');
let dir = process.argv[2];
if (!dir) {
  if (!fs.existsSync(backupsRoot)) {
    console.error('没有任何备份:', backupsRoot);
    process.exit(1);
  }
  const dirs = fs.readdirSync(backupsRoot).filter((d) => fs.existsSync(path.join(backupsRoot, d, 'manifest.json')))
    .sort((a, b) => fs.statSync(path.join(backupsRoot, b)).mtimeMs - fs.statSync(path.join(backupsRoot, a)).mtimeMs);
  if (!dirs.length) { console.error('没有可用的备份清单'); process.exit(1); }
  dir = path.join(backupsRoot, dirs[0]);
}
const manifestPath = path.join(dir, 'manifest.json');
if (!fs.existsSync(manifestPath)) { console.error('找不到备份清单:', manifestPath); process.exit(1); }
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

console.log('回滚备份:', dir);
for (const f of manifest.files || []) {
  if (f.existedBefore && f.backupFile) {
    const src = path.join(dir, f.backupFile);
    fs.mkdirSync(path.dirname(f.originalPath), { recursive: true });
    fs.copyFileSync(src, f.originalPath);
    console.log('已恢复:', f.originalPath);
  } else {
    if (fs.existsSync(f.originalPath)) {
      fs.unlinkSync(f.originalPath);
      console.log('已删除（原本不存在）:', f.originalPath);
    }
  }
}
const installedDir = path.join(cfg.grokHome, 'installed-plugins');
for (const d of manifest.createdDirs || []) {
  const target = path.join(installedDir, d);
  if (fs.existsSync(target) && target.startsWith(installedDir + path.sep)) {
    fs.rmSync(target, { recursive: true, force: true });
    console.log('已删除安装时新增的插件目录:', target);
  }
}
console.log('回滚完成。若 Grok 仍显示插件，请重开相关会话。');
