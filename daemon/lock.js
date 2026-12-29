'use strict';

/**
 * 单实例锁（dataDir 级）。
 * - 默认优先用「先写临时文件再原子 linkSync」消除 open->write 竞态；
 * - 只有明确属于“文件系统不支持硬链接”的错误码才退化到 O_EXCL('wx') fallback；
 * - 任何非预期错误（写满/无权限/只读/句柄耗尽等）一律 fail-closed，拒绝启动，绝不 fail-open。
 */

const fs = require('fs');
const crypto = require('crypto');

const HARDLINK_UNSUPPORTED = new Set(['ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV']);

function defaultPidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return !!(e && e.code === 'EPERM');
  }
}

function parseLockHolder(lockPath, fsMod) {
  try {
    const h = JSON.parse(fsMod.readFileSync(lockPath, 'utf8'));
    return h && typeof h === 'object' ? h : null;
  } catch (e) {
    return null;
  }
}

function errText(prefix, e) {
  const code = e && e.code ? e.code : 'ERR';
  const msg = e && e.message ? e.message : String(e);
  return `${prefix} (${code}): ${msg}`;
}

/** 不支持硬链接的文件系统退化路径（O_EXCL 创建后立即写入完整 JSON，任何非预期错误均 fail-closed）。 */
function acquireLockFallback(lockPath, payload, opts = {}) {
  const fsMod = opts.fsMod || fs;
  const pid = opts.pid !== undefined ? opts.pid : process.pid;
  const pidAlive = opts.pidAlive || defaultPidAlive;
  let lastError = '';

  for (let attempt = 0; attempt < 4; attempt++) {
    let fd = null;
    try {
      fd = fsMod.openSync(lockPath, 'wx');
    } catch (e) {
      if (!e || e.code !== 'EEXIST') {
        return { ok: false, holder: null, error: errText('lock_fallback_failed', e) };
      }
      try {
        const st = fsMod.lstatSync(lockPath);
        if (st && !st.isFile()) {
          return { ok: false, holder: null, error: 'lock_path_not_file' };
        }
      } catch (se) {
        if (se && se.code !== 'ENOENT') {
          return { ok: false, holder: null, error: errText('lock_stat_failed', se) };
        }
      }
      const holder = parseLockHolder(lockPath, fsMod);
      if (holder && holder.pid && holder.pid !== pid && pidAlive(holder.pid)) {
        return { ok: false, holder };
      }
      try {
        fsMod.unlinkSync(lockPath);
      } catch (e2) {
        if (e2 && e2.code !== 'ENOENT') {
          lastError = errText('lock_fallback_unlink_failed', e2);
        }
      }
      continue;
    }

    try {
      fsMod.writeSync(fd, payload);
    } catch (e) {
      try { fsMod.closeSync(fd); } catch (e2) { /* ignore */ }
      try { fsMod.unlinkSync(lockPath); } catch (e2) { /* ignore */ }
      return { ok: false, holder: null, error: errText('lock_fallback_write_failed', e) };
    }
    try { fsMod.closeSync(fd); } catch (e) { /* ignore */ }
    return { ok: true, fallback: true };
  }

  return { ok: false, holder: null, error: lastError || 'lock_fallback_exhausted' };
}

function acquireLock(lockPath, payload, opts = {}) {
  const fsMod = opts.fsMod || fs;
  const pid = opts.pid !== undefined ? opts.pid : process.pid;
  const pidAlive = opts.pidAlive || defaultPidAlive;
  let lastError = '';

  for (let attempt = 0; attempt < 4; attempt++) {
    const tmp = `${lockPath}.tmp.${pid}.${crypto.randomBytes(4).toString('hex')}`;
    try {
      fsMod.writeFileSync(tmp, payload, { mode: 0o600 });
    } catch (e) {
      return { ok: false, holder: null, error: errText('lock_tmp_write_failed', e) };
    }

    try {
      fsMod.linkSync(tmp, lockPath);
      try { fsMod.unlinkSync(tmp); } catch (e) { /* ignore */ }
      return { ok: true };
    } catch (e) {
      try { fsMod.unlinkSync(tmp); } catch (e2) { /* ignore */ }
      if (e && HARDLINK_UNSUPPORTED.has(e.code)) {
        return acquireLockFallback(lockPath, payload, opts);
      }
      if (!e || e.code !== 'EEXIST') {
        return { ok: false, holder: null, error: errText('lock_link_failed', e) };
      }
      try {
        const st = fsMod.lstatSync(lockPath);
        if (st && !st.isFile()) {
          return { ok: false, holder: null, error: 'lock_path_not_file' };
        }
      } catch (se) {
        if (se && se.code !== 'ENOENT') {
          return { ok: false, holder: null, error: errText('lock_stat_failed', se) };
        }
      }
      const holder = parseLockHolder(lockPath, fsMod);
      if (holder && holder.pid && holder.pid !== pid && pidAlive(holder.pid)) {
        return { ok: false, holder };
      }
      const staleName = `${lockPath}.stale.${pid}.${Date.now()}.${crypto.randomBytes(3).toString('hex')}`;
      try {
        fsMod.renameSync(lockPath, staleName);
        try { fsMod.unlinkSync(staleName); } catch (e3) { /* ignore */ }
      } catch (e3) {
        if (e3 && e3.code !== 'ENOENT') {
          lastError = errText('lock_stale_rename_failed', e3);
        }
      }
    }
  }

  return { ok: false, holder: null, error: lastError || 'lock_acquire_exhausted' };
}

function releaseLock(lockPath, pid = process.pid, fsMod = fs) {
  try {
    const holder = JSON.parse(fsMod.readFileSync(lockPath, 'utf8'));
    if (holder && holder.pid === pid) fsMod.unlinkSync(lockPath);
  } catch (e) { /* ignore */ }
}

module.exports = {
  HARDLINK_UNSUPPORTED,
  acquireLock,
  acquireLockFallback,
  releaseLock
};
