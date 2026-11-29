#!/usr/bin/env node
/**
 * test-no-hardcoded-identity.js — 禁止在代码里写死本实例身份
 *
 * 背景（2026-11-28）：
 *   lib/ 曾有 21 处 '若兰' 默认值（audit actor / corrector / source / self）。
 *   多租户下会把账记到别人名下，且换实例全线记错。
 *   本测试把「身份必须从 agent-identity 取」变成机械判据。
 *
 * ⚠️ 2026-11-29 修版：旧版**假绿**，被变异测试当场抓到。
 *   旧版用两条正则猜语法形态：
 *     /(?:actor|corrector|source|self)\s*[:=]\s*['"]([^'"]+)['"]/g   ← 只认「赋值」
 *     /\|\|\s*['"]([^'"]+)['"]/g                                        ← 只认「逻辑或」
 *   于是**函数实参形态**完全漏网：
 *     audit.log('memory.get', {...}, '若兰', agentName, 'success');   ← 旧 lint 看不见
 *   变异测试证明：塞进这一行后旧 lint 仍 exit 0 报「✅ 21 处已收口」。
 *
 *   修法的原则：**不要猜语法形态，直接扫字符串字面量**。
 *   语法形态无穷（实参 / 赋值 / 拼接 / 模板串 / 数组元素…），字符串字面量有限。
 *   代价是要处理「数据 vs 身份」的区分——用**显式 allowlist 标记**解决，
 *   而不是靠正则猜（那正是旧版漏网的根因）。
 *
 * 用法: node test/test-no-hardcoded-identity.js
 */
'use strict';

const fs = require('fs');
const path = require('path');

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log('  ✅ ' + name); }
  else { fail++; console.log('  ❌ ' + name, extra === undefined ? '' : extra); }
};

const ROOT = path.join(__dirname, '..');
const SCAN_DIRS = ['lib', 'scripts'];
// 具体 agent 名：出现在代码里就必须是「已知实例名」或「peer 候选数据」
const NAMES = ['若兰', '若琢', '阿轩', '明德', '舟楫', '小虾', '墨丘', '星尘', '思源', '言蹊', '恺', '澈', '一澜', '若辰'];
// 显式豁免标记：本行（或本文件）在 ALLOW 块内声明的名不算身份归属
const ALLOW_TAG = 'csb-identity-allow';
const ALLOW_START = 'csb-identity-allow-start';
const ALLOW_END = 'csb-identity-allow-end';

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name.endsWith('.js')) out.push(p);
  }
  return out;
}

/** 去掉行注释与块注释，避免把说明文字里的名字当硬编码 */
function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:])\/\/.*$/gm, (m) => m.replace(/[^\n]/g, ' '));
}

/**
 * 显式豁免：成对标记 csb-identity-allow-start / csb-identity-allow-end，
 *   或单行 csb-identity-allow。
 *
 * ⚠️ 实现要点：豁免区间必须在**原始文本**上定位 —— 扫描前会把注释抹成空格，
 *   标记本身也会被抹掉，在抹过的文本里找标记等于永远找不到（踩过一次）。
 *   所以：① 原始文本按行找豁免行号 → ② 抹注释（保留换行，行号不变）→ ③ 按行号判定。
 */
function exemptLines(raw) {
  const lines = raw.split('\n');
  const out = new Set();
  let inBlock = false;
  lines.forEach((l, i) => {
    if (l.includes(ALLOW_START)) { inBlock = true; out.add(i); return; }
    if (inBlock) { out.add(i); if (l.includes(ALLOW_END)) inBlock = false; return; }
    if (l.includes(ALLOW_TAG)) out.add(i);
  });
  return out;
}

const hits = [];
for (const rel of SCAN_DIRS) {
  for (const file of walk(path.join(ROOT, rel))) {
    const raw = fs.readFileSync(file, 'utf8');
    const exempt = exemptLines(raw);
    const text = stripComments(raw);
    // 所有单/双引号字符串字面量
    const re = /(['"])((?:\\.|(?!\1)[^\\])*)\1/g;
    let m;
    while ((m = re.exec(text)) !== null) {
      const lit = m[2];
      if (!NAMES.includes(lit)) continue;
      const line = text.slice(0, m.index).split('\n').length - 1;   // 0-based
      if (exempt.has(line)) continue;
      hits.push(`${path.relative(ROOT, file)}:${line + 1}  '${lit}'`);
    }
  }
}

ok(`代码里无写死的具体 agent 名（扫 ${SCAN_DIRS.join('/')} 全部字符串字面量）`,
  hits.length === 0, hits.join(' | '));

ok('agent-identity 模块存在且导出 resolveAgentName',
  typeof require('../lib/core/agent-identity').resolveAgentName === 'function');

// 判据自身要能红：造一处硬编码，必须被抓到
{
  const probe = "audit.log('x', {}, '若兰', '', 'success');";
  const caught = /(['"])((?:\\.|(?!\1)[^\\])*)\1/g;
  let m; let found = false;
  while ((m = caught.exec(probe)) !== null) { if (NAMES.includes(m[2])) { found = true; break; } }
  ok('判据自检：函数实参形态的硬编码能被本判据抓到', found);
}

console.log(`\n通过: ${pass}\n失败: ${fail}`);
process.exit(fail ? 1 : 0);
