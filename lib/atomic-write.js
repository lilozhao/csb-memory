#!/usr/bin/env node
/**
 * lib/atomic-write.js — 原子写文件（fsync 完整版）
 * ------------------------------------------------------------------
 * 为什么有这个文件（2026-11-28）：
 *   秒悟的代码评审点名表扬「csb-memory/atomic.js:37-63 教科书级：tmp 独占创建→fsync
 *   →rename→目录 fsync」——**该文件当时并不存在**，全仓 fsync 次数 = 0。
 *   评审的表扬是编的，但指出的缺口是真的：当时的 `atomicWrite()` 只有
 *   `writeFileSync(tmp)` + `rename()`，没有 O_EXCL、没有 fsync。
 *
 *   这看起来只是「少两个系统调用」，实际后果不同：
 *     · 无 fsync：rename 完成 ≠ 数据落盘。断电/容器被杀时，目录项可能指向一个
 *       内容还是空块的文件 —— rename 的原子性只保证「要么旧要么新」，
 *       不保证「新的内容真的在盘上」。
 *     · 无 O_EXCL：并发两个写者会用同一个 tmp 名互相覆盖，
 *       于是「原子」变成「两个半成品混一起」。
 *     · 无目录 fsync：文件内容 fsync 了，但**目录项**没落盘，断电后文件可能整个消失。
 *
 * 判据（写下去就要能验）：
 *   ① 临时文件用 `wx` 独占创建 → 撞名直接失败，不覆盖别人的 tmp
 *   ② 写完 fsync(fd) → 内容落盘后才 rename
 *   ③ rename 之后 fsync(dir) → 目录项落盘
 *   ④ 任何一步失败都清理 tmp 并抛错，绝不静默降级
 *
 * 用法：
 *   const { atomicWriteFileSync } = require('../../lib/atomic-write');
 *   atomicWriteFileSync(filePath, content);          // 默认 utf8
 *   atomicWriteFileSync(filePath, buffer, { mode: 0o600 });
 *
 * 维护：若兰 · 2026-11-28
 */
'use strict';

const fs = require('fs');
const path = require('path');

/** 打开目录拿 fd（用于 fsync 目录项）；平台不支持时返回 null */
function openDirFd(dir) {
  try {
    return fs.openSync(dir, 'r');
  } catch {
    return null;   // Windows 等不支持对目录 open → 跳过，但不假装做过
  }
}

/**
 * 原子写文件。
 * @param {string} filePath 目标路径
 * @param {string|Buffer} content 内容
 * @param {{encoding?:string, mode?:number, fsyncDir?:boolean}} [opts]
 * @returns {{bytes:number, tmp:string, synced:boolean, dirSynced:boolean}}
 */
function atomicWriteFileSync(filePath, content, opts = {}) {
  const encoding = opts.encoding || 'utf8';
  const dir = path.dirname(filePath);
  const tmp = `${filePath}.tmp${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;

  let fd = null;
  let synced = false;
  try {
    // ① 独占创建：撞名就失败，绝不覆盖别的写者的 tmp
    fd = fs.openSync(tmp, 'wx', opts.mode);
    fs.writeFileSync(fd, content, { encoding: typeof content === 'string' ? encoding : undefined });

    // ② 内容落盘后，才允许 rename 生效
    try {
      fs.fsyncSync(fd);
      synced = true;
    } catch (e) {
      // 某些文件系统不支持 fsync；如实返回 synced:false，不谎报
      if (e.code !== 'EINVAL' && e.code !== 'ENOTSUP') throw e;
    }
    fs.closeSync(fd);
    fd = null;

    // ③ rename 替换目标
    fs.renameSync(tmp, filePath);
  } catch (e) {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
    try { fs.unlinkSync(tmp); } catch { /* tmp 可能没建成 */ }
    throw e;
  }

  // ④ 目录项落盘（rename 之后做）
  let dirSynced = false;
  if (opts.fsyncDir !== false) {
    const dfd = openDirFd(dir);
    if (dfd !== null) {
      try {
        fs.fsyncSync(dfd);
        dirSynced = true;
      } catch (e) {
        if (e.code !== 'EINVAL' && e.code !== 'ENOTSUP') {
          try { fs.closeSync(dfd); } catch { /* ignore */ }
          throw e;
        }
      }
      try { fs.closeSync(dfd); } catch { /* ignore */ }
    }
  }

  const bytes = typeof content === 'string' ? Buffer.byteLength(content, encoding) : content.length;
  return { bytes, tmp, synced, dirSynced };
}

/** 追加写并 fsync（append 模式也用得上） */
function appendFileSyncDurable(filePath, content, opts = {}) {
  const encoding = opts.encoding || 'utf8';
  const fd = fs.openSync(filePath, 'a', opts.mode);
  try {
    fs.writeFileSync(fd, content, { encoding: typeof content === 'string' ? encoding : undefined });
    try { fs.fsyncSync(fd); } catch (e) {
      if (e.code !== 'EINVAL' && e.code !== 'ENOTSUP') throw e;
    }
  } finally {
    fs.closeSync(fd);
  }
  const bytes = typeof content === 'string' ? Buffer.byteLength(content, encoding) : content.length;
  return { bytes };
}

module.exports = { atomicWriteFileSync, appendFileSyncDurable };
