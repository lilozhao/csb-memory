#!/usr/bin/env node
/**
 * check-cst-timezone.js — CST 时区口径的机械闸门（CST-01 · 2026-12-02 一澜定）
 *
 * 背景：
 *   CSB 落盘时间一律用 CST（UTC+8）。但仓库里曾经同时存在三种写法，
 *   而且**每一种都看着像对的**：
 *
 *     ① `new Date().toISOString()`            → UTC，落盘后比本地差 8 小时
 *     ② `new Date(now - now.getTimezoneOffset()*60000).toISOString().replace('Z','+08:00')`
 *        → 正确性取决于进程 TZ：TZ=Asia/Shanghai 时对，TZ=UTC 时输出
 *          比真实时刻早 8 小时的字符串，标签却写着 +08:00。**同一行两个答案。**
 *     ③ `d.toISOString().slice(0,10)`          → UTC 日切，北京时间 00:00–08:00 记到昨天
 *
 *   这三类共 30 余处。靠人工 review 会漏（写②的人当时就是为了"改成 CST"），
 *   所以做成闸门：**新增一处就红**，不是靠记性。
 *
 * 判据：
 *   - 扫描 lib/ scripts/ bin/ 下所有 .js（不含 test/、不含本文件）
 *   - 命中禁止模式 → 报文件:行号 + 建议写法 → 退出码 1
 *   - 同一行或上一行有 `cst-ok` 注释 → 豁免（用于纯日历运算等确实与口径无关处）
 *
 * 用法：
 *   node scripts/check-cst-timezone.js          # 0 干净 / 1 有违规 / 2 扫描失败
 *   node scripts/check-cst-timezone.js --list   # 只列出，不判失败（迁移期用）
 */

'use strict';

const fs = require('fs');
const path = require('path');

// --root 允许测试指向临时目录（变异自检要能造一个"有违规"的仓库）
const rootArgIdx = process.argv.indexOf('--root');
const ROOT = rootArgIdx >= 0 && process.argv[rootArgIdx + 1]
  ? path.resolve(process.argv[rootArgIdx + 1])
  : path.join(__dirname, '..');
const SCAN_DIRS = ['lib', 'scripts', 'bin'];
const SELF = path.basename(__filename);
const listOnly = process.argv.includes('--list');

/** 禁止模式：{re, why, fix} */
const RULES = [
  {
    id: 'CST-UTC-DAYCUT',
    re: /\.toISOString\(\)\s*\.slice\(\s*0\s*,\s*10\s*\)/,
    why: '按 UTC 切日：北京时间 00:00–08:00 会归到前一天',
    fix: "改用 businessDay() / businessDayOf()",
  },
  {
    id: 'CST-UTC-DAYCUT-ALT',
    re: /\.toISOString\(\)\.substring\(\s*0\s*,\s*10\s*\)/,
    why: '同 UTC 日切（substring 写法）',
    fix: "改用 businessDay() / businessDayOf()",
  },
  {
    id: 'CST-UTC-SPLIT-T',
    re: /\.toISOString\(\)\.split\(\s*['\"]T['"]\)\s*\.?\[?\s*0\s*\]?/,
    why: '按 UTC 取日期部分（split 写法）：北京时间 00:00–08:00 会归到前一天',
    fix: '改用 businessDay() / businessDayOf()（lib/core/business-day）',
  },
  {
    id: 'CST-UTC-TIMESTAMP',
    re: /new Date\(\s*\)\.toISOString\(\)/,
    why: '取当前时刻写成 UTC（尾缀 Z），落盘比本地差 8 小时',
    fix: "改用 cstNow()（lib/core/business-day）",
  },
  {
    id: 'CST-TZ-DEPENDENT',
    re: /getTimezoneOffset\s*\(/,
    why: '按进程时区自算偏移：容器 TZ=UTC 时算出 UTC 钟面却仍标 +08:00，同一行两个答案',
    fix: "改用 cstNow() / cstIso()（偏移写死 +08:00）",
  },
];

function walk(dir, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name.endsWith('.js')) out.push(p);
  }
  return out;
}

const scanDirs = process.argv.includes('--root')
  ? fs.readdirSync(ROOT, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name)
  : SCAN_DIRS;
const files = scanDirs.flatMap((d) => walk(path.join(ROOT, d)))
  .filter((f) => path.basename(f) !== SELF);

const hits = [];
for (const f of files) {
  const rel = path.relative(ROOT, f);
  const lines = fs.readFileSync(f, 'utf8').split('\n');
  lines.forEach((line, i) => {
    // 注释行本身不算违规（说明性文字里会出现这些写法）
    const trimmed = line.trim();
    if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return;
    // cst-ok 豁免：同一行，或紧邻上方 3 行内（允许「说明 + 理由 + 代码」的小块）
    const window = lines.slice(Math.max(0, i - 3), i).join('\n');
    if (/cst-ok/.test(line) || /cst-ok/.test(window)) return;

    for (const rule of RULES) {
      if (rule.re.test(line)) {
        hits.push({ file: rel, lineNo: i + 1, rule: rule.id, why: rule.why, fix: rule.fix, text: trimmed.slice(0, 110) });
        break;
      }
    }
  });
}

console.log(`=== CST 时区口径检查 · 扫描 ${files.length} 个文件 ===\n`);

if (hits.length === 0) {
  console.log('✅ 未发现 UTC / 进程时区依赖写法');
  console.log('\n通过: 1  失败: 0');
  process.exit(0);
}

console.log(`❌ 发现 ${hits.length} 处违规：\n`);
for (const h of hits) {
  console.log(`  ${h.file}:${h.lineNo}  [${h.rule}]`);
  console.log(`    ${h.text}`);
  console.log(`    为什么：${h.why}`);
  console.log(`    怎么改：${h.fix}\n`);
}

const byRule = hits.reduce((m, h) => (m[h.rule] = (m[h.rule] || 0) + 1, m), {});
console.log('按类型：', Object.entries(byRule).map(([k, v]) => `${k}=${v}`).join(' · '));
console.log(`\n通过: 0  失败: ${hits.length}`);

if (listOnly) {
  console.log('\n（--list 模式：仅列出，不判失败）');
  process.exit(0);
}
process.exit(1);
