'use strict';

/**
 * Configuration loader.
 *
 * 源码不写死任何本机路径 / 用户名 / 代理端口 / 个人项目名。
 * 解析顺序：默认值 < 仓库 config.json(可选) < 本地配置(config.local.json 或 BRIDGE_CONFIG) < 环境变量。
 * 本机路径（Grok 安装位置、桌面数据目录、代理）由自动探测或本地配置提供，本地配置在 .gitignore 中。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');

const DEFAULTS = {
  port: 17890,
  host: '127.0.0.1',
  grokHome: '',
  grokBin: '',
  grokAppBin: '',
  desktopDataDir: '',
  agentHudBin: '',
  agentHudRunner: [],
  codexBin: '',
  codexRunner: [],
  codexPollMs: 3000,
  codexIdleRetryMs: 15000,
  desktopPreferSessionSend: false,
  proxy: '',
  nodeBin: '',
  breakerLimit: 8,
  breakerCooldownMs: 0,
  breakerHardLimit: 0,
  claimLeaseMs: 20000,
  busyFallbackMs: 25000,
  wakeTimeoutMs: 300000,
  maxDeliverAttempts: 3,
  defaultWaitTimeoutS: 60,
  maxWaitTimeoutS: 600,
  scanTtlMs: 1000,
  awaitingWatchdogMs: 0,
  staleBusyMs: 0,
  staleRecheckMs: 0,
  appQueueLeaseMs: 0,
  hookToken: '',
  grokRunner: [],
  grokAppRunner: [],
  grokWakeArgs: [],
  grokEnv: {},
  disableGrokDetection: false
};

function homeDir() {
  return process.env.HOME || process.env.USERPROFILE || os.homedir();
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    if (e && e.code === 'ENOENT') return fallback;
    throw new Error(`无法解析配置文件 ${file}: ${e.message}`);
  }
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch (e) {
    return false;
  }
}

function findOnPath(names) {
  const pathVar = process.env.PATH || process.env.Path || '';
  const dirs = pathVar.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      const p = path.join(dir, name);
      if (isFile(p)) return p;
    }
  }
  return '';
}

function exeNames(base, extra) {
  if (process.platform === 'win32') {
    const names = [base + '.exe', base + '.cmd', base];
    return extra ? names.concat(extra) : names;
  }
  return [base];
}

function detectGrokBin(grokHome) {
  const candidates = [];
  if (process.env.BRIDGE_GROK_BIN) candidates.push(process.env.BRIDGE_GROK_BIN);
  candidates.push(path.join(grokHome, 'bin', process.platform === 'win32' ? 'grok.exe' : 'grok'));
  candidates.push(path.join(grokHome, 'bin', 'grok'));
  for (const c of candidates) if (c && isFile(c)) return c;
  return findOnPath(exeNames('grok')) || '';
}

function detectGrokAppBin() {
  if (process.env.BRIDGE_GROK_APP_BIN && isFile(process.env.BRIDGE_GROK_APP_BIN)) {
    return process.env.BRIDGE_GROK_APP_BIN;
  }
  const candidates = [];
  if (process.platform === 'win32') {
    if (process.env.ProgramFiles) candidates.push(path.join(process.env.ProgramFiles, 'Grok', 'grok-app.exe'));
    if (process.env['ProgramFiles(x86)']) candidates.push(path.join(process.env['ProgramFiles(x86)'], 'Grok', 'grok-app.exe'));
    if (process.env.LOCALAPPDATA) candidates.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'Grok', 'grok-app.exe'));
    for (const c of candidates) if (isFile(c)) return c;
    const onPath = findOnPath(['grok-app.exe']);
    if (onPath) return onPath;
    // 运行中的桌面进程路径（只查询，不控制/不结束任何进程）
    try {
      const out = execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', "(Get-Process -Name grok-app -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Path)"],
        { encoding: 'utf8', timeout: 8000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }
      ).trim();
      if (out && isFile(out)) return out;
    } catch (e) { /* ignore */ }
    return '';
  }
  if (process.platform === 'darwin') {
    candidates.push('/Applications/Grok.app/Contents/MacOS/grok-app');
    candidates.push('/Applications/Grok.app/Contents/MacOS/Grok');
  } else {
    candidates.push('/usr/local/bin/grok-app', '/usr/bin/grok-app', path.join(homeDir(), '.local', 'bin', 'grok-app'));
  }
  for (const c of candidates) if (isFile(c)) return c;
  return findOnPath(exeNames('grok-app')) || '';
}

function detectAgentHudBin() {
  if (process.env.BRIDGE_AGENT_HUD_BIN && isFile(process.env.BRIDGE_AGENT_HUD_BIN)) {
    return process.env.BRIDGE_AGENT_HUD_BIN;
  }
  const candidates = [];
  if (process.platform === 'win32') {
    if (process.env.ProgramFiles) candidates.push(path.join(process.env.ProgramFiles, 'Agent HUD', 'Agent HUD.exe'));
    if (process.env['ProgramFiles(x86)']) candidates.push(path.join(process.env['ProgramFiles(x86)'], 'Agent HUD', 'Agent HUD.exe'));
    if (process.env.LOCALAPPDATA) candidates.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'Agent HUD', 'Agent HUD.exe'));
    for (const c of candidates) if (isFile(c)) return c;
    const onPath = findOnPath(['Agent HUD.exe']);
    if (onPath) return onPath;
    try {
      const out = execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', "(Get-Process -Name 'Agent HUD' -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Path)"],
        { encoding: 'utf8', timeout: 8000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }
      ).trim();
      if (out && isFile(out)) return out;
    } catch (e) { /* ignore */ }
    return '';
  }
  return findOnPath(['agent-hud', 'Agent HUD']) || '';
}

function detectCodexBin() {
  if (process.env.BRIDGE_CODEX_BIN && isFile(process.env.BRIDGE_CODEX_BIN)) {
    return process.env.BRIDGE_CODEX_BIN;
  }
  const onPath = findOnPath(exeNames('codex'));
  if (onPath) return onPath;
  if (process.platform === 'win32') {
    const base = path.join(process.env.LOCALAPPDATA || path.join(homeDir(), 'AppData', 'Local'), 'OpenAI', 'Codex', 'bin');
    try {
      const entries = fs.readdirSync(base, { withFileTypes: true });
      const hits = [];
      for (const ent of entries) {
        if (!ent.isDirectory()) continue;
        const p = path.join(base, ent.name, 'codex.exe');
        if (isFile(p)) {
          try { hits.push({ p, mtime: fs.statSync(p).mtimeMs }); } catch (e) { /* ignore */ }
        }
      }
      hits.sort((a, b) => b.mtime - a.mtime);
      if (hits.length) return hits[0].p;
    } catch (e) { /* ignore */ }
  }
  return '';
}

function detectDesktopDataDir() {
  if (process.env.BRIDGE_DESKTOP_DATA_DIR) return process.env.BRIDGE_DESKTOP_DATA_DIR;
  if (process.platform === 'win32') {
    const base = process.env.APPDATA || path.join(homeDir(), 'AppData', 'Roaming');
    return path.join(base, 'grokapp', 'grok-app', 'data');
  }
  if (process.platform === 'darwin') {
    return path.join(homeDir(), 'Library', 'Application Support', 'grokapp', 'grok-app', 'data');
  }
  const base = process.env.XDG_CONFIG_HOME || path.join(homeDir(), '.config');
  return path.join(base, 'grokapp', 'grok-app', 'data');
}

/** 系统代理（仅用于给 grok CLI 子进程补上它不读的系统代理），不在源码里写死端口。 */
function detectSystemProxy() {
  if (process.platform !== 'win32') return '';
  try {
    const out = execFileSync(
      'reg.exe',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }
    );
    const enable = /ProxyEnable\s+REG_DWORD\s+0x([0-9a-fA-F]+)/.exec(out);
    const server = /ProxyServer\s+REG_SZ\s+([^\r\n]+)/.exec(out);
    if (!enable || !server) return '';
    if (parseInt(enable[1], 16) !== 1) return '';
    const raw = server[1].trim();
    // 形如 "host:port" 或 "http=host:port;https=host:port"
    if (/^[a-zA-Z]+=/.test(raw)) {
      const parts = {};
      for (const seg of raw.split(';')) {
        const m = /^([a-zA-Z]+)=(.+)$/.exec(seg.trim());
        if (m) parts[m[1].toLowerCase()] = m[2];
      }
      const hp = parts.https || parts.http || Object.values(parts)[0] || '';
      if (!hp) return '';
      return /^[a-zA-Z]+:\/\//.test(hp) ? hp : 'http://' + hp;
    }
    return /^[a-zA-Z]+:\/\//.test(raw) ? raw : 'http://' + raw;
  } catch (e) {
    return '';
  }
}

function resolveExistingOrDetect(configured, autoDetect, detectFn) {
  if (configured && isFile(configured)) return configured;
  if (autoDetect) {
    const detected = detectFn();
    return detected && isFile(detected) ? detected : '';
  }
  return configured || '';
}

function loadConfig(overrides) {
  const configFile = process.env.BRIDGE_CONFIG || path.join(ROOT, 'config.local.json');
  const baseCfg = readJson(path.join(ROOT, 'config.json'), {});
  const localCfg = readJson(configFile, {});
  const cfg = Object.assign({}, DEFAULTS, baseCfg, localCfg, overrides || {});

  // 环境变量覆盖（只覆盖通用项）
  const envNum = (name) => {
    const v = process.env[name];
    if (v === undefined || v === '') return undefined;
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  };
  if (envNum('BRIDGE_PORT') !== undefined) cfg.port = envNum('BRIDGE_PORT');
  if (process.env.BRIDGE_HOST) cfg.host = process.env.BRIDGE_HOST;
  if (process.env.BRIDGE_DATA_DIR) cfg.dataDir = process.env.BRIDGE_DATA_DIR;
  if (process.env.BRIDGE_PROXY) cfg.proxy = process.env.BRIDGE_PROXY;
  if (process.env.BRIDGE_GROK_HOME) cfg.grokHome = process.env.BRIDGE_GROK_HOME;
  if (process.env.BRIDGE_GROK_SESSIONS_DIR) cfg.grokSessionsDir = process.env.BRIDGE_GROK_SESSIONS_DIR;
  if (process.env.BRIDGE_AGENT_HUD_BIN) cfg.agentHudBin = process.env.BRIDGE_AGENT_HUD_BIN;
  if (process.env.BRIDGE_CODEX_BIN) cfg.codexBin = process.env.BRIDGE_CODEX_BIN;
  if (envNum('BRIDGE_CODEX_POLL_MS') !== undefined) cfg.codexPollMs = envNum('BRIDGE_CODEX_POLL_MS');
  if (envNum('BRIDGE_BREAKER_LIMIT') !== undefined) cfg.breakerLimit = envNum('BRIDGE_BREAKER_LIMIT');
  if (envNum('BRIDGE_BREAKER_COOLDOWN_MS') !== undefined) cfg.breakerCooldownMs = envNum('BRIDGE_BREAKER_COOLDOWN_MS');
  if (envNum('BRIDGE_BREAKER_HARD_LIMIT') !== undefined) cfg.breakerHardLimit = envNum('BRIDGE_BREAKER_HARD_LIMIT');

  cfg.root = ROOT;
  cfg.configFile = configFile;
  cfg.host = cfg.host || '127.0.0.1';
  cfg.port = Number(cfg.port) || DEFAULTS.port;
  cfg.dataDir = path.resolve(ROOT, cfg.dataDir || path.join('data'));
  cfg.statePath = path.join(cfg.dataDir, 'state.json');
  cfg.messagesPath = path.join(cfg.dataDir, 'messages.json');
  cfg.runtimePath = path.join(cfg.dataDir, 'daemon.json');
  cfg.logPath = path.join(cfg.dataDir, 'daemon.log');
  cfg.grokHome = cfg.grokHome ? path.resolve(cfg.grokHome) : (process.env.GROK_HOME ? path.resolve(process.env.GROK_HOME) : path.join(homeDir(), '.grok'));
  cfg.grokSessionsDir = cfg.grokSessionsDir ? path.resolve(cfg.grokSessionsDir) : path.join(cfg.grokHome, 'sessions');
  const autoDetect = cfg.disableGrokDetection !== true;
  cfg.grokBin = resolveExistingOrDetect(cfg.grokBin, autoDetect, () => detectGrokBin(cfg.grokHome));
  cfg.grokAppBin = resolveExistingOrDetect(cfg.grokAppBin, autoDetect, () => detectGrokAppBin());
  cfg.agentHudBin = resolveExistingOrDetect(cfg.agentHudBin, autoDetect, () => detectAgentHudBin());
  cfg.agentHudRunner = Array.isArray(cfg.agentHudRunner) ? cfg.agentHudRunner.map(String).filter(Boolean) : [];
  cfg.codexBin = resolveExistingOrDetect(cfg.codexBin, autoDetect, () => detectCodexBin());
  cfg.codexRunner = Array.isArray(cfg.codexRunner) ? cfg.codexRunner.map(String).filter(Boolean) : [];
  cfg.codexPollMs = Math.max(200, Number(cfg.codexPollMs) || DEFAULTS.codexPollMs);
  cfg.codexIdleRetryMs = Math.max(500, Number(cfg.codexIdleRetryMs) || DEFAULTS.codexIdleRetryMs);
  cfg.desktopPreferSessionSend = cfg.desktopPreferSessionSend === true || process.env.BRIDGE_DESKTOP_PREFER_SESSION_SEND === '1';
  cfg.desktopDataDir = cfg.desktopDataDir ? path.resolve(cfg.desktopDataDir) : detectDesktopDataDir();
  cfg.desktopIndexPath = path.join(cfg.desktopDataDir, 'sessions_index.json');
  cfg.desktopProjectsPath = path.join(cfg.desktopDataDir, 'projects.json');
  cfg.nodeBin = cfg.nodeBin || process.env.BRIDGE_NODE_BIN || process.execPath;
  cfg.proxy = cfg.proxy || detectSystemProxy() || '';
  cfg.breakerLimit = Math.max(1, Number(cfg.breakerLimit) || DEFAULTS.breakerLimit);
  cfg.breakerCooldownMs = Math.max(0, Number(cfg.breakerCooldownMs) || 0);
  cfg.breakerHardLimit = Math.max(0, Number(cfg.breakerHardLimit) || 0);
  cfg.claimLeaseMs = Math.max(1000, Number(cfg.claimLeaseMs) || DEFAULTS.claimLeaseMs);
  cfg.busyFallbackMs = Math.max(1000, Number(cfg.busyFallbackMs) || DEFAULTS.busyFallbackMs);
  cfg.wakeTimeoutMs = Math.max(5000, Number(cfg.wakeTimeoutMs) || DEFAULTS.wakeTimeoutMs);
  cfg.maxDeliverAttempts = Math.max(1, Number(cfg.maxDeliverAttempts) || DEFAULTS.maxDeliverAttempts);
  cfg.defaultWaitTimeoutS = Math.max(1, Number(cfg.defaultWaitTimeoutS) || DEFAULTS.defaultWaitTimeoutS);
  cfg.maxWaitTimeoutS = Math.max(cfg.defaultWaitTimeoutS, Number(cfg.maxWaitTimeoutS) || DEFAULTS.maxWaitTimeoutS);
  cfg.grokEnv = Object.assign({}, DEFAULTS.grokEnv, cfg.grokEnv || {});
  cfg.grokWakeArgs = Array.isArray(cfg.grokWakeArgs) ? cfg.grokWakeArgs.map(String) : [];
  cfg.grokRunner = Array.isArray(cfg.grokRunner) ? cfg.grokRunner.map(String).filter(Boolean) : [];
  cfg.grokAppRunner = Array.isArray(cfg.grokAppRunner) ? cfg.grokAppRunner.map(String).filter(Boolean) : [];
  cfg.scanTtlMs = Math.max(0, Number(cfg.scanTtlMs === undefined ? DEFAULTS.scanTtlMs : cfg.scanTtlMs) || 0);
  cfg.awaitingWatchdogMs = Math.max(0, Number(cfg.awaitingWatchdogMs) || 0);
  cfg.staleBusyMs = Math.max(0, Number(cfg.staleBusyMs) || 0);
  cfg.staleRecheckMs = Math.max(0, Number(cfg.staleRecheckMs) || 0);
  cfg.appQueueLeaseMs = Math.max(0, Number(cfg.appQueueLeaseMs) || 0);
  cfg.hookToken = String(cfg.hookToken || '').trim();
  cfg.baseUrl = `http://${cfg.host}:${cfg.port}`;
  return cfg;
}

function ensureDirs(cfg) {
  fs.mkdirSync(cfg.dataDir, { recursive: true });
}

/** 给 grok CLI 子进程的环境：补代理 + 本地配置里的额外环境变量。 */
function grokChildEnv(cfg, extra) {
  const env = Object.assign({}, process.env, cfg.grokEnv || {}, extra || {});
  if (cfg.proxy) {
    env.HTTPS_PROXY = cfg.proxy;
    env.HTTP_PROXY = cfg.proxy;
    env.https_proxy = cfg.proxy;
    env.http_proxy = cfg.proxy;
    const cur = (env.NO_PROXY || env.no_proxy || '').split(',').map(s => s.trim()).filter(Boolean);
    for (const h of ['127.0.0.1', 'localhost', '::1']) if (!cur.includes(h)) cur.push(h);
    env.NO_PROXY = cur.join(',');
    env.no_proxy = cur.join(',');
  }
  return env;
}

module.exports = {
  ROOT,
  DEFAULTS,
  loadConfig,
  ensureDirs,
  grokChildEnv,
  detectGrokBin,
  detectGrokAppBin,
  detectAgentHudBin,
  detectCodexBin,
  detectDesktopDataDir,
  detectSystemProxy,
  homeDir,
  isFile,
  readJson
};
