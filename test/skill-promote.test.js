/**
 * skill-promote.test.js — W4 经验 → 技能资产化验收
 * 运行：node test/skill-promote.test.js
 *
 * 必须证明的三件事：
 *   ① 无测试 / 测试恒绿 → 拒绝（负例要真红）
 *   ② 正例能落盘，且带 origin=refine 标记
 *   ③ 晋升事件是 W1 事件，可回滚（目录进 trash）
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const CARD_LIB = require('../lib/skill-card');
const PROMOTE = path.join(ROOT, 'scripts', 'skill-promote.js');
const REFINE = path.join(ROOT, 'scripts', 'refine.js');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'csb-skill-'));
const SKILLS = path.join(TMP, 'skills');
const ENV = {
  ...process.env,
  CSB_SKILLS_ROOT: SKILLS,
  CSB_REFINE_HISTORY: path.join(TMP, 'h.jsonl'),
  CSB_REFINE_UNDO: path.join(TMP, 'undo'),
  CSB_MEMORY_DIR: path.join(TMP, 'mem'),
  CSB_REFINE_EXPERIENCE_DIR: path.join(TMP, 'exp'),
  CSB_REFINE_RAW_DIR: path.join(TMP, 'raw'),
};
fs.mkdirSync(SKILLS, { recursive: true });
fs.mkdirSync(ENV.CSB_REFINE_RAW_DIR, { recursive: true });

let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ✅ ${name}`); }
  catch (e) { failed++; console.log(`  ❌ ${name}\n     ${e.message}`); }
}

/** 造一个候选目录 */
function makeCandidate(name, opts = {}) {
  const dir = path.join(TMP, `cand-${name}-${Math.random().toString(36).slice(2, 6)}`);
  fs.mkdirSync(path.join(dir, 'lib'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'test'), { recursive: true });

  fs.writeFileSync(path.join(dir, 'SKILL.md'), `# ${name}\n\n${opts.description || '测试技能'}\n`);
  fs.writeFileSync(path.join(dir, 'lib', 'impl.js'), opts.impl ||
    "exports.check = (x) => x === 'ok';\n");
  fs.writeFileSync(path.join(dir, 'test', 'impl.test.js'), opts.testBody || `
const assert = require('assert');
const { check } = require('../lib/impl');
assert.strictEqual(check('ok'), true);
assert.strictEqual(check('bad'), false);
console.log('all green');
`);

  const card = {
    name,
    description: opts.description || '把一条重复两次的经验固化成可调用技能',
    reference: { type: 'node', import: './lib/impl.js', callable: 'check', call_pattern: "check('ok')" },
    arguments: { x: { type: 'string', required: true, description: '待校验值' } },
    provenance: opts.provenance || ['exp:exp_real_1'],
    expiry: 'never',
    side_effects: 'none',
    test: { command: 'node test/impl.test.js' },
    implementation: { path: 'lib/impl.js', type: 'node' },
    files: ['SKILL.md', 'lib/impl.js', 'test/impl.test.js'],
    ...opts.card,
  };
  fs.writeFileSync(path.join(dir, 'card.json'), JSON.stringify(card, null, 2));
  return { dir, card };
}

function promote(dirArg, extra = []) {
  const r = spawnSync(process.execPath, [PROMOTE, '--dir', dirArg, ...extra], { env: ENV, encoding: 'utf8' });
  let out = null;
  try { out = JSON.parse(r.stdout); } catch { /* 保留原文 */ }
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, out };
}

console.log('\n=== W4 技能资产化验收 ===\n');

// ── 契约层 ──────────────────────────────────────────────

test('C1 缺 test.command → E_NO_TEST', () => {
  const { card } = makeCandidate('no-test', { card: { test: {} } });
  const errs = CARD_LIB.validateCard(card);
  assert.ok(errs.some((e) => e.code === 'E_NO_TEST'));
});

test('C2 provenance 无 exp: 锚 → E_NO_EXPERIENCE_SOURCE', () => {
  const { card } = makeCandidate('no-exp', { provenance: ['raw:r1'] });
  const errs = CARD_LIB.validateCard(card);
  assert.ok(errs.some((e) => e.code === 'E_NO_EXPERIENCE_SOURCE'));
});

test('C3 缺 side_effects → E_NO_SIDE_EFFECTS', () => {
  const { card } = makeCandidate('no-se', { card: { side_effects: '' } });
  const errs = CARD_LIB.validateCard(card);
  assert.ok(errs.some((e) => e.code === 'E_NO_SIDE_EFFECTS'));
});

test('C4 files 不含 SKILL.md → E_NO_SKILL_MD', () => {
  const { card } = makeCandidate('no-md', { card: { files: ['lib/impl.js', 'test/impl.test.js'] } });
  const errs = CARD_LIB.validateCard(card);
  assert.ok(errs.some((e) => e.code === 'E_NO_SKILL_MD'));
});

test('C5 路径穿越 → 拒绝', () => {
  assert.throws(() => CARD_LIB.safeJoin(TMP, '../../etc/passwd'), /非法路径|越界/);
});

// ── 门槛层（真实执行） ─────────────────────────────────

test('G1 测试本身失败 → E_TEST_NOT_GREEN', () => {
  const { dir } = makeCandidate('red-test', {
    testBody: "console.error('boom'); process.exit(1);\n",
  });
  const r = promote(dir);
  assert.strictEqual(r.code, 1);
  assert.ok(r.stderr.includes('E_TEST_NOT_GREEN'), r.stderr);
});

test('G2 测试恒绿（不检验实现）→ E_TEST_ALWAYS_GREEN', () => {
  const { dir } = makeCandidate('always-green', {
    testBody: "console.log('nothing asserted');\n",
  });
  const r = promote(dir);
  assert.strictEqual(r.code, 1);
  assert.ok(r.stderr.includes('E_TEST_ALWAYS_GREEN'), r.stderr);
});

test('G3 实现缺失 → E_FILE_MISSING', () => {
  const { dir } = makeCandidate('missing-impl');
  fs.unlinkSync(path.join(dir, 'lib', 'impl.js'));
  const r = promote(dir);
  assert.strictEqual(r.code, 1);
  assert.ok(r.stderr.includes('E_FILE_MISSING'), r.stderr);
});

// ── 正例 + 回滚 ────────────────────────────────────────

let promotedId = null;

test('P1 正例：测试绿 + 变异红 → 落盘且带 origin=refine', () => {
  const { dir, card } = makeCandidate('preflight-check');
  const r = promote(dir, ['--apply']);
  assert.strictEqual(r.code, 0, r.stderr || r.stdout);

  const target = path.join(SKILLS, card.name);
  assert.ok(fs.existsSync(path.join(target, 'SKILL.md')));
  assert.ok(fs.existsSync(path.join(target, 'lib', 'impl.js')));
  const marker = JSON.parse(fs.readFileSync(path.join(target, '.csb-refine.json'), 'utf8'));
  assert.strictEqual(marker.origin, 'refine');
  assert.ok(marker.verification.mutation.exit > 0);

  const hist = fs.readFileSync(ENV.CSB_REFINE_HISTORY, 'utf8').trim().split('\n').map(JSON.parse);
  const rec = hist[hist.length - 1];
  assert.strictEqual(rec.applied, true);
  assert.strictEqual(rec.edits[0].kind, 'skill');
  promotedId = rec.id;
});

test('P2 同名再晋升 → E_ID_EXISTS（不覆盖）', () => {
  const { dir, card } = makeCandidate('preflight-check');
  const r = promote(dir, ['--apply']);
  assert.strictEqual(r.code, 1);
  assert.ok(r.stderr.includes('E_ID_EXISTS') || r.stderr.includes('E_TARGET_EXISTS'), r.stderr);
  assert.ok(fs.existsSync(path.join(SKILLS, card.name, 'SKILL.md')));
});

test('P3 手写技能同名（无 marker）→ E_TARGET_EXISTS', () => {
  const name = 'handwritten-skill';
  fs.mkdirSync(path.join(SKILLS, name), { recursive: true });
  fs.writeFileSync(path.join(SKILLS, name, 'SKILL.md'), '# handwritten\n');
  const { dir } = makeCandidate(name);
  const r = promote(dir, ['--apply']);
  assert.strictEqual(r.code, 1);
  assert.ok(r.stderr.includes('E_TARGET_EXISTS'), r.stderr);
  assert.strictEqual(fs.readFileSync(path.join(SKILLS, name, 'SKILL.md'), 'utf8'), '# handwritten\n');
});

test('P4 回滚：技能目录进 trash，history 记 rollbackOf', () => {
  assert.ok(promotedId, 'P1 没拿到事件 id');
  const r = spawnSync(process.execPath, [REFINE, '--rollback', promotedId], { env: ENV, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(!fs.existsSync(path.join(SKILLS, 'preflight-check')), '目录应已移走');
  const trash = path.join(ENV.CSB_REFINE_UNDO, 'trash');
  assert.ok(fs.existsSync(trash) && fs.readdirSync(trash).length > 0, '应在 trash 里留底');
  const hist = fs.readFileSync(ENV.CSB_REFINE_HISTORY, 'utf8').trim().split('\n').map(JSON.parse);
  assert.strictEqual(hist[hist.length - 1].rollbackOf, promotedId);
});

test('P5 dry-run 不落盘', () => {
  const { dir, card } = makeCandidate('dry-only');
  const r = promote(dir, ['--dry-run']);
  assert.strictEqual(r.code, 0, r.stderr);
  assert.ok(!fs.existsSync(path.join(SKILLS, card.name)));
});

console.log(`\n结果: ${passed} passed, ${failed} failed\n`);
fs.rmSync(TMP, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
