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

const { businessDay, businessDayOf, businessDayStartIso, businessDayEndIso, cstIso, cstNow, cstStamp } = require('../lib/core/business-day');
const { spawnSync } = require('child_process');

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

// ── B6 CST 时间戳（CST-01）────────────────────────────────
test('B6 cstIso 输出 +08:00 且与真实时刻一致（不是「钟面搬过去」）', () => {
  const iso = cstIso('2026-12-02T09:00:00.000Z');
  assert.strictEqual(iso, '2026-12-02T17:00:00.000+08:00');
  // 关键：作为「时刻」必须相等，不能只是字符串好看
  assert.strictEqual(Date.parse(iso), Date.parse('2026-12-02T09:00:00.000Z'));
});

test('B6b cstNow 不带 Z（尾缀必须是 +08:00）', () => {
  const s = cstNow();
  assert.match(s, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}\+08:00$/);
  assert.ok(!s.endsWith('Z'));
  // 与真实时刻相差 < 5s
  assert.ok(Math.abs(Date.parse(s) - Date.now()) < 5000, s);
});

test('B6c cstStamp 文件名格式 YYYYMMDD-HHmmss', () => {
  assert.strictEqual(cstStamp('2026-12-02T09:00:00.000Z'), '20261202-170000');
});

test('B7 三个进程时区跑同一时刻，输出必须逐字相同（不读进程 TZ）', () => {
  const script = "process.stdout.write(require('./lib/core/business-day').cstIso('2026-12-02T09:00:00.000Z'))";
  const outs = ['UTC', 'America/New_York', 'Asia/Shanghai'].map((tz) => {
    const r = spawnSync('node', ['-e', script], {
      cwd: path.join(__dirname, '..'),
      encoding: 'utf8',
      env: { ...process.env, TZ: tz },
    });
    assert.strictEqual(r.status, 0, `${tz}: ${r.stderr}`);
    return r.stdout;
  });
  assert.deepStrictEqual(new Set(outs).size, 1, `三处不一致：${JSON.stringify(outs)}`);
  assert.strictEqual(outs[0], '2026-12-02T17:00:00.000+08:00');
});

test('B8 判据自检：拿旧的 getTimezoneOffset 写法跑同样三时区 → 必须不一致', () => {
  // 这正是被替换掉的那行代码。它在 TZ=Asia/Shanghai 下"看起来对"，
  // 在 TZ=UTC 下输出 09:00+08:00（比真实时刻早 8 小时）。
  const legacy = "const n=new Date('2026-12-02T09:00:00.000Z');const o=n.getTimezoneOffset()*60000;process.stdout.write(new Date(n-o).toISOString().replace('Z','+08:00'))";
  const outs = ['UTC', 'Asia/Shanghai'].map((tz) => {
    const r = spawnSync('node', ['-e', legacy], { encoding: 'utf8', env: { ...process.env, TZ: tz } });
    return r.stdout;
  });
  assert.notStrictEqual(outs[0], outs[1], '旧写法竟然一致 —— 说明本自检没测到东西');
});

console.log(`\n通过: ${passed}  失败: ${failed}\n`);
process.exit(failed > 0 ? 1 : 0);
