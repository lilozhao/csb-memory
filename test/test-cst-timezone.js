#!/usr/bin/env node
/**
 * test-cst-timezone.js — CST 口径闸门的行为测试（CST-01）
 *
 * 为什么有这个文件：
 *   `scripts/check-cst-timezone.js` 是"防止再写 UTC"的闸门。但闸门本身
 *   也可能坏（正则写错、豁免范围过大），坏掉的闸门比没有闸门更危险 ——
 *   它会给人"已经守住了"的错觉。所以这里既测「现在干净」，
 *   也测「造一处违规它必须红」。
 *
 * 判据：
 *   T1 当前仓库通过闸门（exit 0）
 *   T2 临时仓库里放 `new Date().toISOString()` → 必须 exit 1 并报出该文件
 *   T3 临时仓库里放 `getTimezoneOffset()` → 必须 exit 1（这是"看起来改成 CST"的陷阱）
 *   T4 临时仓库里放 `.toISOString().slice(0,10)` → 必须 exit 1
 *   T5 合法写法（cstNow / businessDay）+ cst-ok 豁免 → 必须 exit 0
 *   T6 变异自检：把闸门正则改成永不匹配 → T2/T3 必须红
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO = path.join(__dirname, '..');
const CHECKER = path.join(REPO, 'scripts', 'check-cst-timezone.js');

let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ✅ ${name}`); }
  catch (e) { failed++; console.log(`  ❌ ${name}: ${e.message}`); }
}

function run(args, opts = {}) {
  return spawnSync('node', [CHECKER, ...args], { encoding: 'utf8', timeout: 30000, ...opts });
}

/** 造一个临时"仓库"：lib/<name>.js 里放给定内容 */
function makeRepo(code) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cst-gate-'));
  fs.mkdirSync(path.join(dir, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'lib', 'sample.js'), code, 'utf8');
  return dir;
}

console.log('=== CST 口径闸门 ===\n');

// T1
test('T1 当前仓库通过闸门（exit 0）', () => {
  const r = run([]);
  assert.strictEqual(r.status, 0, `闸门报红：\n${r.stdout}`);
  assert.match(r.stdout, /未发现 UTC/);
});

// T2
test('T2 出现 new Date().toISOString() → exit 1 且点名文件', () => {
  const dir = makeRepo("const t = new Date().toISOString();\n");
  const r = run(['--root', dir]);
  assert.strictEqual(r.status, 1, `应当报红，实际 exit=${r.status}\n${r.stdout}`);
  assert.match(r.stdout, /sample\.js:1/);
  assert.match(r.stdout, /CST-UTC-TIMESTAMP/);
  fs.rmSync(dir, { recursive: true, force: true });
});

// T3
test('T3 出现 getTimezoneOffset() → exit 1（"改成 CST"的陷阱写法）', () => {
  const dir = makeRepo(
    "const offset = new Date().getTimezoneOffset() * 60000;\n" +
    "const t = new Date(Date.now() - offset).toISOString().replace('Z', '+08:00');\n"
  );
  const r = run(['--root', dir]);
  assert.strictEqual(r.status, 1, `应当报红，实际 exit=${r.status}\n${r.stdout}`);
  assert.match(r.stdout, /CST-TZ-DEPENDENT/);
  fs.rmSync(dir, { recursive: true, force: true });
});

// T4
test('T4 出现 toISOString().slice(0,10) → exit 1（UTC 日切）', () => {
  const dir = makeRepo("const day = new Date().toISOString().slice(0, 10);\n");
  const r = run(['--root', dir]);
  assert.strictEqual(r.status, 1, `应当报红，实际 exit=${r.status}\n${r.stdout}`);
  assert.match(r.stdout, /CST-UTC-DAYCUT/);
  fs.rmSync(dir, { recursive: true, force: true });
});

// T5
test('T5 合法写法 + cst-ok 豁免 → exit 0（不许误伤）', () => {
  const dir = makeRepo(
    "const { cstNow, businessDay } = require('./business-day');\n" +
    'const a = cstNow();\n' +
    'const b = businessDay();\n' +
    '// cst-ok: 纯日历回环校验，与"此刻属于哪一天"无关\n' +
    "const c = new Date('2026-12-02T00:00:00Z').toISOString().slice(0, 10);\n"
  );
  const r = run(['--root', dir]);
  assert.strictEqual(r.status, 0, `不应报红，实际 exit=${r.status}\n${r.stdout}`);
  fs.rmSync(dir, { recursive: true, force: true });
});

// T6 变异自检
test('T6 判据自检：把闸门改成永不匹配 → T2/T3 必须红', () => {
  const dir = makeRepo("const t = new Date().toISOString();\n");
  // 复制闸门到临时目录，并把规则表清空（最彻底的变异：闸门还在跑，但什么都不拦）
  const gateCopy = path.join(dir, 'checker.js');
  const src = fs.readFileSync(CHECKER, 'utf8');
  const mutated = src.replace('const RULES = [', 'const RULES = []; const _RULES_ORIG = [');
  assert.notStrictEqual(mutated, src, '变异没生效：规则表锚点没找到');
  fs.writeFileSync(gateCopy, mutated, 'utf8');
  const r = spawnSync('node', [gateCopy, '--root', dir], { encoding: 'utf8', timeout: 30000 });
  // 变异后：本应报红的样例被放过 → 证明 T2/T3 的判据确实依赖那两条正则，不是恒红
  assert.strictEqual(r.status, 0, `变异后仍报红，说明命中不是来自这两条正则（判据无效）\n${r.stdout}`);
  fs.rmSync(dir, { recursive: true, force: true });
});

console.log(`\n通过: ${passed}  失败: ${failed}\n`);
process.exit(failed > 0 ? 1 : 0);
