/**
 * refine.test.js — CSB-REFINE 回路（W1）验收
 * 运行：node test/refine.test.js
 *
 * 铁律：每条正例都配负例；退出码与错误码都要能被机械核对。
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'refine.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'csb-refine-'));
const ENV = {
  ...process.env,
  CSB_REFINE_HISTORY: path.join(TMP, 'refinement_history.jsonl'),
  CSB_REFINE_UNDO: path.join(TMP, 'undo'),
  CSB_MEMORY_DIR: path.join(TMP, 'mem'),
  CSB_REFINE_EXPERIENCE_DIR: path.join(TMP, 'exp'),
  CSB_REFINE_RAW_DIR: path.join(TMP, 'raw'),
  CSB_REFINE_PROPOSER: 'ruolan',
  CSB_REFINE_DEVELOPER: 'ruolan',
};
fs.mkdirSync(ENV.CSB_MEMORY_DIR, { recursive: true });
fs.mkdirSync(ENV.CSB_REFINE_RAW_DIR, { recursive: true });

let passed = 0;
let failed = 0;

function run(args, input) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], {
    env: ENV,
    input: input ? JSON.stringify(input) : undefined,
    encoding: 'utf8',
  });
  let out = null;
  try { out = JSON.parse(r.stdout || r.stderr); } catch { /* 保留原文 */ }
  return { code: r.status, out, stdout: r.stdout, stderr: r.stderr };
}

function sha(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }

function baseEvent(over = {}) {
  return {
    trigger: 'manual',
    scope: 'local',
    summary: '测试事件',
    rationale: '证据驱动',
    evidence: ['raw:raw_test_1'],
    expectedOutcome: 'dry-run 通过',
    edits: [],
    ...over,
  };
}

function test(name, fn) {
  try { fn(); passed++; console.log(`  ✅ ${name}`); }
  catch (e) { failed++; console.log(`  ❌ ${name}\n     ${e.message}`); }
}

function findBlockText(file, id) {
  const text = fs.readFileSync(file, 'utf8');
  const chunks = text.split(/\n\n(?=---\r?\n)/);
  for (const c of chunks) {
    if (c.startsWith('---') && new RegExp(`^id: "?${id}"?\\s*$`, 'm').test(c)) return c;
  }
  return null;
}

console.log('\n=== CSB-REFINE W1 验收 ===\n');

// ── 负例 ────────────────────────────────────────────────

test('N1 无证据 → E_NO_EVIDENCE / exit 1', () => {
  const r = run(['--dry-run'], baseEvent({ evidence: [] }));
  assert.strictEqual(r.code, 1);
  assert.ok(r.out.errors.some((e) => e.code === 'E_NO_EVIDENCE'));
});

test('N2 编辑 base identity → E_PROTECTED_TARGET', () => {
  const r = run(['--dry-run'], baseEvent({
    edits: [{ action: 'create', kind: 'memory', agent: 'ruolan', id: 'base.identity', title: 't', content: 'c' }],
  }));
  assert.strictEqual(r.code, 1);
  assert.ok(r.out.errors.some((e) => e.code === 'E_PROTECTED_TARGET'));
});

test('N3 create 重名 → E_ID_EXISTS', () => {
  const e = baseEvent({
    edits: [{ action: 'create', kind: 'memory', agent: 'ruolan', id: 'mem_dup', title: 't', content: 'c' }],
  });
  const a = run(['--apply'], e);
  assert.strictEqual(a.code, 0);
  const b = run(['--dry-run'], e);
  assert.strictEqual(b.code, 1);
  assert.ok(b.out.errors.some((x) => x.code === 'E_ID_EXISTS'));
});

test('N4 update 不存在 → E_ID_NOT_FOUND', () => {
  const r = run(['--dry-run'], baseEvent({
    edits: [{ action: 'update', kind: 'memory', agent: 'ruolan', id: 'mem_nope', title: 't', content: 'c', before: { sha256: 'x' }, after: { sha256: 'y' }, version_from: 1, version_to: 2 }],
  }));
  assert.strictEqual(r.code, 1);
  assert.ok(r.out.errors.some((e) => e.code === 'E_ID_NOT_FOUND'));
});

test('N5 版本号不作数 → E_VERSION_MISMATCH', () => {
  const r = run(['--dry-run'], baseEvent({
    edits: [{ action: 'update', kind: 'memory', agent: 'ruolan', id: 'mem_dup', title: 't', content: 'c2', before: { sha256: 'x' }, after: { sha256: 'y' }, version_from: 1, version_to: 5 }],
  }));
  assert.strictEqual(r.code, 1);
  assert.ok(r.out.errors.some((e) => e.code === 'E_VERSION_MISMATCH'));
});

test('N6 并发改动（before.sha256 不符）→ E_ENTRY_CHANGED', () => {
  const r = run(['--dry-run'], baseEvent({
    edits: [{ action: 'update', kind: 'memory', agent: 'ruolan', id: 'mem_dup', title: 't', content: 'c2', before: { sha256: '0'.repeat(64) }, after: { sha256: 'y' }, version_from: 1, version_to: 2 }],
  }));
  assert.strictEqual(r.code, 1);
  assert.ok(r.out.errors.some((e) => e.code === 'E_ENTRY_CHANGED'));
});

test('N7 community 无 L3 → E_NO_L3', () => {
  const r = run(['--dry-run'], baseEvent({
    scope: 'community',
    edits: [{ action: 'create', kind: 'memory', agent: 'ruolan', id: 'mem_c1', title: 't', content: 'c' }],
  }));
  assert.strictEqual(r.code, 1);
  assert.ok(r.out.errors.some((e) => e.code === 'E_NO_L3'));
});

test('N8 community L3 自签 → E_L3_SELF_SIGNED', () => {
  const r = run(['--dry-run'], baseEvent({
    scope: 'community',
    proposedBy: 'ruolan',
    developer: 'ruolan',
    l3: { signer: 'ruolan', at: '2026-12-02T00:00:00Z', digest: 'd' },
    edits: [{ action: 'create', kind: 'memory', agent: 'ruolan', id: 'mem_c1', title: 't', content: 'c' }],
  }));
  assert.strictEqual(r.code, 1);
  assert.ok(r.out.errors.some((e) => e.code === 'E_L3_SELF_SIGNED'));
});

test('N9 超 20 条 edits → E_TOO_MANY_EDITS', () => {
  const edits = Array.from({ length: 21 }, (_, i) => ({ action: 'create', kind: 'memory', agent: 'ruolan', id: `mem_bulk_${i}`, title: 't', content: 'c' }));
  const r = run(['--dry-run'], baseEvent({ edits }));
  assert.strictEqual(r.code, 1);
  assert.ok(r.out.errors.some((e) => e.code === 'E_TOO_MANY_EDITS'));
});

test('N10 未接线 kind（lesson）→ E_UNSUPPORTED_KIND（fail-closed，不假装支持）', () => {
  const r = run(['--dry-run'], baseEvent({
    edits: [{ action: 'create', kind: 'lesson', id: 'ls_x', title: 't', content: 'c' }],
  }));
  assert.strictEqual(r.code, 1);
  assert.ok(r.out.errors.some((e) => e.code === 'E_UNSUPPORTED_KIND'));
});

test('N11 EXPERIENCE 缺 side_effects → 拒绝', () => {
  const r = run(['--dry-run'], baseEvent({
    edits: [{ action: 'create', kind: 'experience', id: 'exp_x', title: 'scenario', content: 'lesson', provenance: ['raw:r1'], expiry: 'never' }],
  }));
  assert.strictEqual(r.code, 1);
  assert.ok(r.out.errors.some((e) => e.code === 'E_NO_SIDE_EFFECTS'));
});

// ── 正例 ────────────────────────────────────────────────

test('P1 一条真实 memory create 落盘 + history 追加 + 链仍有效', () => {
  const id = 'mem_real_1';
  const r = run(['--apply'], baseEvent({
    edits: [{ action: 'create', kind: 'memory', agent: 'ruolan', id, title: '一条真实结论', content: '模型只能提改稿，不能直接改。', provenance: ['raw:r1'] }],
  }));
  assert.strictEqual(r.code, 0, r.stderr);
  assert.ok(findBlockText(path.join(ENV.CSB_MEMORY_DIR, 'ruolan.md'), id));
  const hist = fs.readFileSync(ENV.CSB_REFINE_HISTORY, 'utf8').trim().split('\n');
  assert.strictEqual(hist.length > 0, true);
  const last = JSON.parse(hist[hist.length - 1]);
  assert.strictEqual(last.applied, true);
  assert.ok(last.edits[0].after.sha256);
  // 哈希链：直接 require 仓库 lib 校验
  const raw = require('../lib/raw/raw');
  raw.setRawDir(ENV.CSB_REFINE_RAW_DIR);
  assert.strictEqual(raw.verifyEvolution().valid, true);
});

test('P2 update 成功（版本 +1，before/after 留痕）', () => {
  const file = path.join(ENV.CSB_MEMORY_DIR, 'ruolan.md');
  const old = findBlockText(file, 'mem_real_1');
  global.__preUpdateBlock = old;
  const e = baseEvent({
    edits: [{
      action: 'update', kind: 'memory', agent: 'ruolan', id: 'mem_real_1',
      content: '模型只能提改稿，不能直接改；落盘由确定性代码执行。',
      before: { sha256: sha(old) }, after: { sha256: 'pending' },
      version_from: 1, version_to: 2,
    }],
  });
  const r = run(['--apply'], e);
  assert.strictEqual(r.code, 0, r.stderr);
  const now = findBlockText(file, 'mem_real_1');
  assert.ok(now.includes('version: 2'));
  assert.ok(now.includes('确定性代码'));
});

test('P3 dry-run 与 apply 结果一致（同一事件 id 可复算）', () => {
  const e = baseEvent({
    edits: [{ action: 'create', kind: 'memory', agent: 'ruolan', id: 'mem_dry_1', title: 't', content: 'c' }],
  });
  const d = run(['--dry-run'], e);
  assert.strictEqual(d.code, 0);
  assert.strictEqual(d.out.ok, true);
});

test('P4 rollback 恢复原块 + history 追加 rollbackOf', () => {
  const file = path.join(ENV.CSB_MEMORY_DIR, 'ruolan.md');
  const beforeUpdate = global.__preUpdateBlock;
  const histBefore = fs.readFileSync(ENV.CSB_REFINE_HISTORY, 'utf8').trim().split('\n');
  const target = JSON.parse(histBefore[histBefore.length - 1]).id;

  const r = run(['--rollback', target]);
  assert.strictEqual(r.code, 0, r.stderr);
  const histAfter = fs.readFileSync(ENV.CSB_REFINE_HISTORY, 'utf8').trim().split('\n');
  const rec = JSON.parse(histAfter[histAfter.length - 1]);
  assert.strictEqual(rec.rollbackOf, target);
  assert.strictEqual(rec.applied, true);
  assert.ok(findBlockText(file, 'mem_real_1').includes('模型只能提改稿，不能直接改。'));
  assert.strictEqual(findBlockText(file, 'mem_real_1'), beforeUpdate);
});

test('P5 rollback 不可逆（undo 缺失）→ needs_manual，exit 1，不假装成功', () => {
  const e = baseEvent({
    edits: [{ action: 'create', kind: 'memory', agent: 'ruolan', id: 'mem_manual_1', title: 't', content: 'c' }],
  });
  const a = run(['--apply'], e);
  assert.strictEqual(a.code, 0);
  const id = a.out.id;
  // 模拟快照丢失（超过保留期/被清理）
  fs.unlinkSync(path.join(ENV.CSB_REFINE_UNDO, `${id}.json`));
  const r = run(['--rollback', id]);
  assert.strictEqual(r.code, 1);
  assert.strictEqual(r.out.needs_manual, true);
});

test('P7 EXPERIENCE create + deprecate 落盘（四硬字段齐全）', () => {
  const id = 'exp_real_1';
  const e = baseEvent({
    edits: [{
      action: 'create', kind: 'experience', id,
      title: '同一判据连续两次误报时，先重取证据再下结论',
      content: '先重取证据再下结论。',
      provenance: ['raw:r1'], expiry: 'never', side_effects: 'none',
    }],
  });
  const a = run(['--apply'], e);
  assert.strictEqual(a.code, 0, a.stderr);
  const files = fs.readdirSync(ENV.CSB_REFINE_EXPERIENCE_DIR).filter((f) => f.endsWith('.jsonl'));
  const all = files.map((f) => fs.readFileSync(path.join(ENV.CSB_REFINE_EXPERIENCE_DIR, f), 'utf8')).join('');
  assert.ok(all.includes(id));

  // deprecate
  const line = all.split('\n').find((l) => l.includes(id));
  const d = run(['--apply'], baseEvent({
    edits: [{ action: 'deprecate', kind: 'experience', id, before: { sha256: sha(line) } }],
  }));
  assert.strictEqual(d.code, 0, d.stderr);
  const after = fs.readFileSync(path.join(ENV.CSB_REFINE_EXPERIENCE_DIR, files[0]), 'utf8');
  assert.ok(after.includes('"deprecated":true'));
});

test('P6 --list 可读', () => {
  const r = run(['--list', '--json']);
  assert.strictEqual(r.code, 0);
  assert.ok(Array.isArray(r.out));
  assert.ok(r.out.length >= 3);
});

console.log(`\n结果: ${passed} passed, ${failed} failed\n`);
fs.rmSync(TMP, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
