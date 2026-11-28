#!/usr/bin/env node
/**
 * atomic.js — 记忆档案的原子写 / 进程间锁
 *
 * 背景（2026-11-28）：
 *   memory.add / feedback 主路径一直是 readFileSync + writeFileSync。
 *   写到一半崩溃 = 档案被截断；两个进程同时写 = 后写覆盖先写。
 *   原子 tmp+rename 此前只覆盖了 access_count 回写，主路径漏网。
 *
 * 约束：
 *   - 同步 API（memory.js 全同步，不改成 async）
 *   - 不引入新依赖（用 O_EXCL 锁文件）
 *   - 锁超时/陈旧锁要能自愈，不能把记忆写死
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const LOCK_TIMEOUT_MS = 15000;
const LOCK_STALE_MS = 60000;
const _sleep = new Int32Array(new SharedArrayBuffer(4));

function _tmpPath(filePath) {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const rand = crypto.randomBytes(6).toString('hex');
  return path.join(dir, `.${base}.tmp-${process.pid}-${Date.now()}-${rand}`);
}

/**
 * 原子写：同目录 tmp → fsync → rename → fsync(dir)。
 * rename 在同一文件系统内是原子的：读者只会看到旧文件或新文件，不会看到半截。
 */
function atomicWriteFileSync(filePath, data, options = {}) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = _tmpPath(filePath);
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'wx', options.mode || 0o600);
    fs.writeFileSync(fd, data, options.encoding || 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, filePath);
    // 目录 fsync：确保 rename 本身落盘（部分文件系统/Windows 不支持，失败不致命）
    //   高频追加可传 fsyncDir:false 换吞吐：最坏是掉电丢「最后一次 rename」，
    //   仍是旧版或新版，不会出现半截文件。
    if (options.fsyncDir !== false) {
      try {
        const dfd = fs.openSync(dir, 'r');
        try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); }
      } catch { /* best-effort */ }
    }
  } catch (e) {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* noop */ } }
    try { fs.unlinkSync(tmp); } catch { /* noop */ }
    throw e;
  }
}

/** 取锁（同步）。返回 release 函数；拿不到抛错。 */
function acquireFileLock(filePath, options = {}) {
  const timeoutMs = options.timeoutMs || LOCK_TIMEOUT_MS;
  const staleMs = options.staleMs || LOCK_STALE_MS;
  // 目录互斥：mkdir 在本地/overlay 文件系统上是原子的。
  // 不做排队公平性——拿不到就等，超时就抛错（调用方明确知道没写进去），
  // 绝不降级成「无锁直写」造成静默丢条目。
  const lockDir = `${filePath}.lock`;
  fs.mkdirSync(path.dirname(lockDir), { recursive: true });
  const start = Date.now();
  let waitMs = 5 + Math.floor(Math.random() * 10);

  for (;;) {
    try {
      fs.mkdirSync(lockDir);
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      // 陈旧锁自愈：持有者被 kill -9 时目录会留下
      try {
        const st = fs.statSync(lockDir);
        if (Date.now() - st.mtimeMs > staleMs) {
          try { fs.rmdirSync(lockDir); } catch { /* 竞态：别人刚清掉 */ }
          continue;
        }
      } catch { /* 锁刚被释放 */ }
      if (Date.now() - start > timeoutMs) {
        throw new Error(`记忆文件锁超时 ${timeoutMs}ms: ${lockDir}`);
      }
      Atomics.wait(_sleep, 0, 0, waitMs);
      waitMs = Math.min(100, Math.ceil(waitMs * 1.5));
    }
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    try { fs.rmdirSync(lockDir); } catch { /* 已被清理 */ }
  };
}

/** 在文件锁内执行 fn；异常也会释放锁。 */
function withFileLock(filePath, fn, options = {}) {
  const release = acquireFileLock(filePath, options);
  try {
    return fn();
  } finally {
    release();
  }
}

/**
 * 追加一行（JSONL）并 fsync。
 * O_APPEND 保证多进程追加不互相覆盖；单行通常 < PIPE_BUF，写入是原子的。
 */
function appendLineSync(filePath, line) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const text = String(line).endsWith('\n') ? String(line) : `${line}\n`;
  const fd = fs.openSync(filePath, 'a', 0o600);
  try {
    fs.writeFileSync(fd, text, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

module.exports = { atomicWriteFileSync, acquireFileLock, withFileLock, appendLineSync };
