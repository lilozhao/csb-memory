#!/usr/bin/env node
/**
 * test-no-hardcoded-identity.js — 禁止在 lib/ 里写死本实例身份
 *
 * 背景（2026-11-28）：
 *   lib/ 曾有 21 处 '若兰' 默认值（audit actor / corrector / source / self）。
 *   多租户下会把账记到别人名下，且换实例全线记错。
 *   本测试把「身份必须从 agent-identity 取」变成机械判据。
 *
 * 允许：bid-signal.js 的 KNOWN_PEERS（peer 候选词表，不是身份归属）。
 */
'use strict';

const fs = require('fs');
const path = require('path');

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log('  ✅ ' + name); }
  else { fail++; console.log('  ❌ ' + name, extra === undefined ? '' : extra); }
};

const LIB = path.join(__dirname, '..', 'lib');
const NAMES = ['若兰', '若琢', '阿轩', '明德', '舟楫'];
// 只抓「身份归属」赋值，不抓词表/注释
const PATTERNS = [
  /(?:actor|corrector|source|self)\s*[:=]\s*['"]([^'"]+)['"]/g,
  /\|\|\s*['"]([^'"]+)['"]/g,
];

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name.endsWith('.js')) out.push(p);
  }
  return out;
}

const hits = [];
for (const file of walk(LIB)) {
  // 身份解析器自身要列出候选名；peer 词表是数据不是归属
  if (/agent-identity\.js$/.test(file)) continue;
  if (/bid-signal\.js$/.test(file)) continue;
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  lines.forEach((line, i) => {
    const t = line.trim();
    if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) return;
    for (const re of PATTERNS) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(line)) !== null) {
        if (NAMES.includes(m[1])) hits.push(`${path.relative(LIB, file)}:${i + 1} ${m[0].trim()}`);
      }
    }
  });
}

ok('lib/ 无写死的身份归属（21 处已收口）', hits.length === 0, hits.join(' | '));
ok('agent-identity 模块存在且导出 resolveAgentName',
  typeof require('../lib/core/agent-identity').resolveAgentName === 'function');

console.log(`\n通过: ${pass}\n失败: ${fail}`);
process.exit(fail ? 1 : 0);
