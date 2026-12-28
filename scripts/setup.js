#!/usr/bin/env node
'use strict';

/**
 * 本机初始化：
 *  - 首次运行时把探测到的本机路径/代理写进 config.local.json（gitignored）
 *  - 生成/补全 hookToken（Hook 端点路径里的随机 token，防本机误触发）
 *  - 按当前配置从模板生成 grok-plugin/.mcp.json 与 grok-plugin/hooks/hooks.json（gitignored）
 *  - 不修改任何全局 Grok 配置（插件安装走 scripts/install-plugin.js，需显式确认）
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { loadConfig, ensureDirs, detectGrokAppBin, detectSystemProxy, detectDesktopDataDir } = require('../lib/config');

let cfg = loadConfig();
ensureDirs(cfg);

const localConfigPath = path.join(cfg.root, 'config.local.json');
let local;
let existed = fs.existsSync(localConfigPath);
if (!existed) {
  local = {
    port: cfg.port,
    hookToken: crypto.randomBytes(16).toString('hex'),
    grokBin: cfg.grokBin || '',
    grokAppBin: cfg.grokAppBin || detectGrokAppBin() || '',
    desktopDataDir: cfg.desktopDataDir || detectDesktopDataDir() || '',
    proxy: detectSystemProxy() || '',
    nodeBin: process.execPath
  };
  fs.writeFileSync(localConfigPath, JSON.stringify(local, null, 2) + '\n', 'utf8');
} else {
  try { local = JSON.parse(fs.readFileSync(localConfigPath, 'utf8')); } catch (e) { local = null; }
  if (!local || typeof local !== 'object') {
    throw new Error(`本地配置 ${localConfigPath} 不是合法 JSON，请先修复或删除后重跑`);
  }
  if (!local.hookToken) {
    local.hookToken = crypto.randomBytes(16).toString('hex');
    fs.writeFileSync(localConfigPath, JSON.stringify(local, null, 2) + '\n', 'utf8');
  }
}

// 重新加载，确保拿到刚写入的本地配置（含 hookToken）
cfg = loadConfig();
ensureDirs(cfg);
if (!cfg.hookToken) throw new Error('hookToken 生成失败');

function render(templateFile, outFile, vars) {
  const isJson = outFile.toLowerCase().endsWith('.json');
  let text = fs.readFileSync(templateFile, 'utf8');
  for (const [k, v] of Object.entries(vars)) {
    // JSON 模板里的值必须做 JSON 字符串转义（Windows 路径含反斜杠）
    const val = isJson ? JSON.stringify(String(v)).slice(1, -1) : String(v);
    text = text.split('{{' + k + '}}').join(val);
  }
  if (/\{\{[A-Z_]+\}\}/.test(text)) throw new Error(`模板 ${templateFile} 仍有未替换变量`);
  if (isJson) {
    try { JSON.parse(text); } catch (e) { throw new Error(`生成 ${outFile} 不是合法 JSON: ${e.message}`); }
  }
  fs.writeFileSync(outFile, text, 'utf8');
}

const pluginDir = path.join(cfg.root, 'grok-plugin');
render(
  path.join(pluginDir, 'hooks', 'hooks.template.json'),
  path.join(pluginDir, 'hooks', 'hooks.json'),
  { BASE_URL: cfg.baseUrl, HOOK_TOKEN: cfg.hookToken }
);
render(
  path.join(pluginDir, '.mcp.json.template'),
  path.join(pluginDir, '.mcp.json'),
  { NODE_BIN: cfg.nodeBin, MCP_SERVER: path.join(cfg.root, 'mcp', 'server.js'), ROOT: cfg.root }
);

console.log('grok-chat-bridge setup 完成');
console.log(`  配置文件:  ${localConfigPath}${existed ? '（已存在，已补全缺失项）' : '（已生成）'}`);
console.log(`  数据目录:  ${cfg.dataDir}`);
console.log(`  总机地址:  ${cfg.baseUrl}`);
console.log(`  Hook令牌:  ${cfg.hookToken ? '已配置（见 config.local.json 的 hookToken）' : '缺失'}`);
console.log(`  Grok CLI:  ${cfg.grokBin || '(未探测到，请配置 grokBin 或 BRIDGE_GROK_BIN)'}`);
console.log(`  Grok 桌面: ${cfg.grokAppBin || '(未探测到，请配置 grokAppBin 或 BRIDGE_GROK_APP_BIN)'}`);
console.log(`  桌面数据:  ${cfg.desktopDataDir}`);
console.log(`  代理:      ${cfg.proxy || '(未探测到)'}`);
console.log(`  已生成:    ${path.join(pluginDir, '.mcp.json')}`);
console.log(`  已生成:    ${path.join(pluginDir, 'hooks', 'hooks.json')}`);
console.log('下一步: node scripts/start.js 启动总机；全局插件安装见 README（会先备份并需用户确认）。');
