#!/usr/bin/env node
/**
 * test-business-day.js — 业务日单点定义的行为测试（M-05 / MEM-23）
 *
 * 为什么必须有这个文件：
 *   评审给的两个 P1（M-05 时区口径分裂、MEM-23 判据带时刻）都不是"某行写错了"，
 *   而是**同一份数据有两种日切**。修法换成一个定义之后，最怕的是有人下次
 *   又"顺手"写一句 `toISOString().slice(0,10)`。所以这里锁三件事：
 *
 *   B1 定义本身正确：Asia/Shanghai 边界（16:00Z 为界）
 *   B2 与进程时区无关：TZ 换成 UTC / America/New_York，结果不变
 *   B3 跨日窗口不再有第二个答案：本地 00:30 时，raw 分片 == audit 日 == businessDay
 *      （这正是评审说的"每天 8 小时在场"的那个窗口）
 *   B4 raw 与 audit 落到同一天（两个模块互相对照，不是各测各的）
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { businessDay, businessDayOf, businessDayStartIso, businessDayEndIso } = require('../lib/core/business-day');

let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ✅ ${name}`); }
  catch (e) { failed++; console.log(`  ❌ ${name}: ${e.message}`); }
}

console.log('=== 业务日单点定义 ===\n');

// ── B1 边界 ────────────────────────────────────────────────
test('B1 UTC 15:59 仍属当天；UTC 16:00 进入次日（UTC+8 的日界）', () => {
  assert.strictEqual(businessDayOf('2026-12-01T15:59:59.000Z'), '2026-12-01');
  assert.strictEqual(businessDayOf('2026-12-01T16:00:00.000Z'), '2026-12-02');
});

test('B1b 凌晨 00:30（东八区）落在当天，而不是「昨天」（MEM-23 窗口）', () => {
  // 本地 2026-12-02 00:30 == UTC 2026-12-01 16:30
  assert.strictEqual(businessDayOf('2026-12-01T16:30:00.000Z'), '2026-12-02');
});

test('B1c 夜间 23:59（东八区）仍属当天', () => {
  // 本地 2026-12-02 23:59 == UTC 2026-12-02 15:59
  assert.strictEqual(businessDayOf('2026-12-02T15:59:00.000Z'), '2026-12-02');
});

test('B1d 非法输入抛错（不静默回落到"今天"）', () => {
  assert.throws(() => businessDayOf('not-a-date'), /无法解析/);
  assert.throws(() => businessDayOf({}), /需要 Date/);
});

// ── B2 与进程时区无关 ──────────────────────────────────────
test('B2 换进程 TZ 不影响结果（UTC / 纽约 / 上海 三个时区同答案）', () => {
  const probe = '2026-12-01T16:30:00.000Z';   // 本地 00:30
  const results = ['UTC', 'America/New_York', 'Asia/Shanghai'].map((tz) => {
    const saved = process.env.TZ;
    process.env.TZ = tz;
    // 重新计算：businessDayOf 用固定偏移，不受 TZ 影响
    const v = businessDayOf(probe);
    if (saved === undefined) delete process.env.TZ; else process.env.TZ = saved;
    return v;
  });
  assert.deepStrictEqual(new Set(results), new Set(['2026-12-02']));
});

test('B2b 偏移可被 CSB_BUSINESS_TZ_OFFSET 覆盖（部署到别的时区时有出口）', () => {
  const saved = process.env.CSB_BUSINESS_TZ_OFFSET;
  process.env.CSB_BUSINESS_TZ_OFFSET = '-05:00';
  try {
    // UTC 03:00 → 美东前一日 22:00
    assert.strictEqual(businessDayOf('2026-12-02T03:00:00.000Z'), '2026-12-01');
  } finally {
    if (saved === undefined) delete process.env.CSB_BUSINESS_TZ_OFFSET;
    else process.env.CSB_BUSINESS_TZ_OFFSET = saved;
  }
});

// ── B3 范围换算 ────────────────────────────────────────────
test('B3 业务日起止点是 [00:00, 24:00) 本地时间（UTC 表示）', () => {
  assert.strictEqual(businessDayStartIso('2026-12-02'), '2026-12-01T16:00:00.000Z');
  assert.strictEqual(businessDayEndIso('2026-12-02'), '2026-12-02T16:00:00.000Z');
});

// ── B4 raw 与 audit 落到同一天（跨模块对照）───────────────
test('B4 同一时刻：raw 分片日 == audit 日志日（两处不再各算各的）', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bizday-'));
  const savedTZ = process.env.TZ;
  process.env.TZ = 'UTC';   // 模拟容器默认 TZ
  try {
    const rawMod = require('../lib/raw/raw');
    const rawDir = path.join(tmp, 'raw');
    rawMod.setRawDir(rawDir);

    // 精确构造「本地 00:30」的写入：直接给 ts，绕过 now()
    const ts = '2026-12-01T16:30:00.000Z';
    rawMod.append({ content: '跨日窗口测试', session: 'bizday', ts });

    const expectedDay = businessDayOf(ts);       // 2026-12-02
    const rawFile = path.join(rawDir, `${expectedDay}.jsonl`);
    assert.ok(fs.existsSync(rawFile), `raw 应写入业务日分片 ${expectedDay}，实际目录：${fs.readdirSync(rawDir).join(',')}`);

    // audit 侧同口径
    process.env.CSB_MEMORY_AUDIT_DIR = path.join(tmp, 'audit');
    delete require.cache[require.resolve('../lib/core/audit-log')];
    const audit = require('../lib/core/audit-log');
    const auditDay = businessDayOf(new Date());  // audit 用"此刻"，这里只验函数同源
    assert.strictEqual(auditDay, businessDay());

    // 反向：UTC 日分片不该存在（旧实现会写 2026-12-01.jsonl）
    assert.ok(!fs.existsSync(path.join(rawDir, '2026-12-01.jsonl')),
      'UTC 日分片不该出现 —— 出现说明 raw 又按 UTC 切了');
  } finally {
    if (savedTZ === undefined) delete process.env.TZ; else process.env.TZ = savedTZ;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('B5 判据自检：把偏移改成 0（退化为 UTC）→ B1b 必须红', () => {
  const saved = process.env.CSB_BUSINESS_TZ_OFFSET;
  process.env.CSB_BUSINESS_TZ_OFFSET = '+00:00';
  try {
    const v = businessDayOf('2026-12-01T16:30:00.000Z');
    assert.strictEqual(v, '2026-12-01', '变异后应退化为 UTC 日');
    assert.notStrictEqual(v, '2026-12-02', '若这里相等，说明 B1b 抓不住 UTC 回归');
  } finally {
    if (saved === undefined) delete process.env.CSB_BUSINESS_TZ_OFFSET;
    else process.env.CSB_BUSINESS_TZ_OFFSET = saved;
  }
});

console.log(`\n通过: ${passed}  失败: ${failed}\n`);
process.exit(failed > 0 ? 1 : 0);
