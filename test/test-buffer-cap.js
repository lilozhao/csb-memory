#!/usr/bin/env node
/**
 * test-buffer-cap.js — 追加缓冲的上限与失败口径
 *
 * 为什么要有这个文件（2026-11-29 自查发现）：
 *   flush() 写失败时会**保留缓冲等下次重试**——这是对的（宁可重试也不丢数据）。
 *   但此前**没有上限**：写盘持续失败时缓冲无限增长。
 *   实测：6 轮 × 60 条 add、每轮 flush 全失败 → 缓冲 60→120→…→360 条，一条没掉。
 *   持续写失败 = 内存泄漏。
 *
 * 本文件锁住三条：
 *   ① 缓冲有上限（batchStatus 能看到 bytes / maxBytes）
 *   ② 超上限且落盘失败 → **报错**，不静默丢、不假装收下
 *   ③ 超上限但落盘成功 → 不报错，数据正常落盘
 *
 * 判据自检：把上限判定去掉 → ② 必须变红。
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ✅ ${name}`);
  } catch (e) {
    failed++;
    console.log(`  ❌ ${name}: ${e.message}`);
  }
}

console.log('=== 追加缓冲上限测试 ===\n');

/**
 * 造一个「写盘永远失败」的夹具：
 * 把目标档案路径占位成目录 → readFileSync 抛 EISDIR → flush 必失败。
 */
function failingSetup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csb-mem-cap-'));
  process.env.CSB_MEMORY_DIR = dir;
  // 审计日志也指到临时目录：测试不该写进仓里的生产审计日志（每次 append 都 fsync，又慢又脏）
  process.env.CSB_MEMORY_AUDIT_DIR = path.join(dir, '_audit');
  // 清掉 require 缓存，让 CSB_MEMORY_DIR 生效
  for (const k of Object.keys(require.cache)) {
    if (k.includes('csb-memory')) delete require.cache[k];
  }
  const memory = require('../lib/core/memory.js');
  const target = path.join(dir, 'capAgent.md');
  fs.mkdirSync(target, { recursive: true }); // 占位成目录 → 写不进去
  return { dir, memory, target };
}

function cleanup(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* noop */ }
}

test('batchStatus 能报出缓冲字节数与上限（可观测）', () => {
  const { dir, memory } = failingSetup();
  const st = memory.batchStatus();
  assert.ok(typeof st.bytes === 'number', '应报 bytes');
  assert.ok(typeof st.maxBytes === 'number' && st.maxBytes > 0, '应报上限');
  assert.strictEqual(st.maxBytes, Number(process.env.CSB_MEMORY_MAX_BUFFER_BYTES || 8 * 1024 * 1024));
  cleanup(dir);
});

test('缓冲超过上限且落盘失败 → 报错（不静默丢数据、不假装收下）', () => {
  const { dir, memory } = failingSetup();
  // 把上限调到很小，逼它撞线
  process.env.CSB_MEMORY_MAX_BUFFER_BYTES = '300';
  for (const k of Object.keys(require.cache)) {
    if (k.includes('csb-memory')) delete require.cache[k];
  }
  const mem2 = require('../lib/core/memory.js');
  const target = path.join(dir, 'capAgent2.md');
  fs.mkdirSync(target, { recursive: true });

  mem2.beginBatch();
  let threw = null;
  const n = 40;
  for (let i = 0; i < n; i++) {
    try {
      mem2.add({ agent: 'capAgent2', content: `条目 ${i} ` + 'x'.repeat(120) });
    } catch (e) {
      threw = e;
      break;
    }
  }
  assert.ok(threw, `超上限且写盘失败时必须报错，实际没抛（${n} 条都没拦住）`);
  assert.match(threw.message, /未写入|未落盘/, '报错要说清「数据没落盘」');
  assert.match(threw.message, /缓冲超过上限/, '报错要点名是上限问题');
  cleanup(dir);
});

test('落盘正常时不受上限影响（不误伤正常批量写）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csb-mem-ok-'));
  process.env.CSB_MEMORY_DIR = dir;
  process.env.CSB_MEMORY_AUDIT_DIR = path.join(dir, '_audit');
  process.env.CSB_MEMORY_MAX_BUFFER_BYTES = '4096';
  for (const k of Object.keys(require.cache)) {
    if (k.includes('csb-memory')) delete require.cache[k];
  }
  const memory = require('../lib/core/memory.js');

  memory.beginBatch();
  for (let i = 0; i < 10; i++) {
    memory.add({ agent: 'okAgent', content: `条目 ${i} ` + 'x'.repeat(50) });
  }
  const r = memory.endBatch();
  assert.ok(!r.errors || r.errors.length === 0, `正常写不该有错误：${JSON.stringify(r.errors)}`);
  const f = path.join(dir, 'okAgent.md');
  assert.ok(fs.existsSync(f), '档案应落盘');
  const txt = fs.readFileSync(f, 'utf8');
  assert.ok(txt.includes('条目 0') && txt.includes('条目 9'), '数据应完整落盘');
  cleanup(dir);
});

test('判据自检：把上限判定去掉 → 本测试必须红', () => {
  const { dir, memory } = failingSetup();
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'core', 'memory.js'), 'utf8');
  // 变异：让上限检查永远不成立
  const mutated = src.replace('if (_bufferBytes(key) > MAX_BUFFER_BYTES) {', 'if (false && _bufferBytes(key) > MAX_BUFFER_BYTES) {');
  assert.notStrictEqual(mutated, src, '变异没生效：找不到上限判定那行');

  // 把变异版放到临时目录跑（不改仓库）
  const tmpLib = fs.mkdtempSync(path.join(os.tmpdir(), 'csb-mem-mut-'));
  const libDir = path.join(tmpLib, 'lib', 'core');
  fs.mkdirSync(libDir, { recursive: true });
  const cp = require('child_process');
  cp.execSync(`cp -r ${path.join(__dirname, '..', 'lib', 'core')}/* ${libDir}/`);
  // 复制完再写变异版（顺序反了会把变异覆盖掉）
  fs.writeFileSync(path.join(libDir, 'memory.js'), mutated, 'utf8');

  process.env.CSB_MEMORY_DIR = dir;
  process.env.CSB_MEMORY_MAX_BUFFER_BYTES = '300';
  const memMut = require(path.join(libDir, 'memory.js'));
  const target = path.join(dir, 'capAgent3.md');
  fs.mkdirSync(target, { recursive: true });

  memMut.beginBatch();
  let threw = null;
  for (let i = 0; i < 40; i++) {
    try { memMut.add({ agent: 'capAgent3', content: `条目 ${i} ` + 'x'.repeat(120) }); }
    catch (e) { threw = e; break; }
  }
  assert.strictEqual(threw, null, '变异后不该报错 → 说明本判据真的在盯上限');

  cleanup(dir);
  cleanup(tmpLib);
});

console.log(`\n通过: ${passed}\n失败: ${failed}\n`);
process.exit(failed > 0 ? 1 : 0);
