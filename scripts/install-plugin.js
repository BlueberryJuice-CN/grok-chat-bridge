#!/usr/bin/env node
'use strict';

/**
 * 正式安装 Grok 插件（会改动全局配置）：
 *   默认只是预演：打印将执行的命令、将备份的文件、可能的变化，不做任何修改。
 *   加 --yes 才真正执行：
 *     1) 先备份 ~/.grok/installed-plugins/registry.json 与 ~/.grok/config.toml 到 data/backups/plugin-install-<time>/
 *     2) 记录 installed-plugins 现有目录（用于回滚时清理新增目录）
 *     3) 运行 `grok plugin install <grok-plugin 目录> --trust`
 *     4) 生成改动前后精确 diff，存入备份目录并打印
 *
 * 回滚：node scripts/rollback.js [备份目录]
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { loadConfig, grokChildEnv, isFile } = require('../lib/config');
const { lineDiff } = require('../lib/diff');

function ts() {
  return new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
}

function listDirs(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
  } catch (e) { return []; }
}

function readIf(p) {
  try { return fs.readFileSync(p, 'utf8'); } catch (e) { return null; }
}

const yes = process.argv.includes('--yes');
const cfg = loadConfig();
const pluginDir = path.join(cfg.root, 'grok-plugin');
const mcpFile = path.join(pluginDir, '.mcp.json');
const hooksFile = path.join(pluginDir, 'hooks', 'hooks.json');

if (!isFile(mcpFile) || !isFile(hooksFile)) {
  console.error('插件生成文件不存在，请先运行: node scripts/setup.js');
  process.exit(1);
}
if (!cfg.grokBin || !isFile(cfg.grokBin)) {
  console.error('未找到 grok CLI，请检查 config.local.json 的 grokBin');
  process.exit(1);
}

const installedDir = path.join(cfg.grokHome, 'installed-plugins');
const registryPath = path.join(installedDir, 'registry.json');
const configPath = path.join(cfg.grokHome, 'config.toml');
const targets = [registryPath, configPath];
const beforeFiles = new Map(targets.map((p) => [p, readIf(p)]));
const installedBefore = listDirs(installedDir);

console.log('=== 将要执行的命令 ===');
console.log(`"${cfg.grokBin}" plugin install "${pluginDir}" --trust`);
console.log('\n=== 将被备份/可能被改动的文件 ===');
for (const p of targets) console.log(`  ${p}  (${beforeFiles.get(p) == null ? '不存在' : '存在'})`);
console.log(`  ${installedDir} 下将新增插件副本目录（安装后记录）`);
console.log('\n=== 插件内容（已按本机配置生成）===');
console.log('  .mcp.json:', mcpFile);
console.log('  hooks    :', hooksFile);

if (!yes) {
  console.log('\n[预演] 未做任何修改。确认后执行: node scripts/install-plugin.js --yes');
  process.exit(0);
}

const backupDir = path.join(cfg.dataDir, 'backups', 'plugin-install-' + ts());
fs.mkdirSync(backupDir, { recursive: true });

const manifest = {
  createdAt: new Date().toISOString(),
  command: [cfg.grokBin, 'plugin', 'install', pluginDir, '--trust'],
  files: [],
  installedBefore,
  createdDirs: []
};
for (const p of targets) {
  const before = beforeFiles.get(p);
  if (before == null) {
    manifest.files.push({ originalPath: p, backupFile: null, existedBefore: false });
  } else {
    const backupFile = path.join(backupDir, path.basename(p));
    fs.writeFileSync(backupFile, before, 'utf8');
    manifest.files.push({ originalPath: p, backupFile: path.basename(backupFile), existedBefore: true });
  }
}
fs.writeFileSync(path.join(backupDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');

console.log('\n=== 开始安装（备份已保存）===');
console.log('备份目录:', backupDir);
const r = spawnSync(cfg.grokBin, ['plugin', 'install', pluginDir, '--trust'], {
  cwd: cfg.root,
  env: grokChildEnv(cfg),
  encoding: 'utf8',
  timeout: 180000
});
if (r.stdout) console.log(r.stdout.trim());
if (r.stderr) console.error(r.stderr.trim());
console.log('exit code:', r.status);

const diffs = [];
for (const p of targets) {
  const after = readIf(p);
  const before = beforeFiles.get(p);
  if (after !== before) {
    const file = path.basename(p) + '.diff.txt';
    const d = lineDiff(before == null ? '' : before, after == null ? '' : after, p + ' (before)', p + ' (after)');
    fs.writeFileSync(path.join(backupDir, file), d, 'utf8');
    diffs.push({ file, diff: d });
  }
}
const installedAfter = listDirs(installedDir);
manifest.createdDirs = installedAfter.filter((d) => !installedBefore.includes(d));
manifest.installExitCode = r.status;
manifest.diffs = diffs.map((d) => d.file);
fs.writeFileSync(path.join(backupDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');

console.log('\n=== 改动 diff ===');
if (!diffs.length) console.log('(registry.json / config.toml 内容未变；只复制了插件目录)');
for (const d of diffs) {
  console.log('\n--- ' + d.file + ' ---');
  console.log(d.diff);
}
if (manifest.createdDirs.length) console.log('\n新增插件目录:', manifest.createdDirs.join(', '));
console.log('\n备份与 diff 已保存:', backupDir);
console.log('一键回滚: node scripts/rollback.js "' + backupDir + '"');
process.exit(r.status === 0 ? 0 : 1);
