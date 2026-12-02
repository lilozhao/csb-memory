/**
 * refine-review.test.js — W2 异构评审闸门验收
 * 运行：node test/refine-review.test.js
 *
 * 重点：影子模式不拦、enforce 才拦；同模型自评必拒；unverified 不得当通过。
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const lib = require('../lib/refine-review');
const REFINE = path.join(__dirname, '..', 'scripts', 'refine.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'csb-review-'));

let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ✅ ${name}`); }
  catch (e) { failed++; console.log(`  ❌ ${name}\n     ${e.message}`); }
}

const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const PUB_PEM = publicKey.export({ type: 'spki', format: 'pem' });
const PRIV_PEM = privateKey.export({ type: 'pkcs8', format: 'pem' });

function proposal(over = {}) {
  return {
    trigger: 'manual',
    scope: 'local',
    summary: '把一条重复两次的失败沉淀成经验',
    evidence: ['raw:raw_1', 'file:scripts/x.js:12'],
    expectedOutcome: '同类失败前先跑一次预检',
    edits: [{ action: 'create', kind: 'memory', agent: 'ruolan', id: 'mem_r1', title: 't', content: 'c' }],
    proposer: { model: 'deepseek/deepseek-flash', host: 'host-a', instance: 'main' },
    ...over,
  };
}

function verdictFor(p, over = {}) {
  const v = {
    proposalDigest: lib.proposalDigest(p),
    shouldRefine: true,
    rationale: '证据 raw_1 显示同一失败出现两次，符合候选条件',
    instructions: '先跑预检，再改',
    evidence: ['raw:raw_1', 'file:scripts/x.js:12'],
    falsification: '如果不该沉淀，最可能是这是一次性环境问题，第二次只是同因未消',
    readingOrder: ['evidence', 'proposal_self_assessment'],
    verifier: {
      model: 'claude-sonnet-4',
      providerModelId: 'claude-sonnet-4-20250514',
      host: 'host-b',
      instance: 'reviewer',
      publicKey: PUB_PEM,
    },
    ...over,
  };
  v.verifier = { ...v.verifier };
  if (!v.verifier.signature) v.verifier.signature = lib.signVerdict(v, PRIV_PEM);
  return v;
}

function codes(r) { return r.errors.map((e) => e.code); }

console.log('\n=== W2 异构评审闸门验收 ===\n');

// ── 判定层 ──────────────────────────────────────────────

test('V1 正例：异构 + 证据覆盖 + 自证伪 → pass', () => {
  const p = proposal();
  const r = lib.validateVerdict(verdictFor(p), p);
  assert.strictEqual(r.decision, 'pass', JSON.stringify(r.errors));
});

test('V2 同模型自评 → E_SAME_MODEL', () => {
  const p = proposal();
  const v = verdictFor(p);
  v.verifier.model = 'deepseek/deepseek-flash';
  v.verifier.signature = lib.signVerdict(v, PRIV_PEM);
  const r = lib.validateVerdict(v, p);
  assert.strictEqual(r.decision, 'invalid');
  assert.ok(codes(r).includes('E_SAME_MODEL'));
});

test('V3 缺 provider 返回的 model id → E_NO_PROVIDER_MODEL_ID', () => {
  const p = proposal();
  const v = verdictFor(p);
  delete v.verifier.providerModelId;
  v.verifier.signature = lib.signVerdict(v, PRIV_PEM);
  const r = lib.validateVerdict(v, p);
  assert.ok(codes(r).includes('E_NO_PROVIDER_MODEL_ID'));
});

test('V4 伪造签名 → E_BAD_SIGNATURE', () => {
  const p = proposal();
  const v = verdictFor(p);
  v.verifier.signature = Buffer.from('not-a-real-signature').toString('base64');
  const r = lib.validateVerdict(v, p);
  assert.ok(codes(r).includes('E_BAD_SIGNATURE'));
});

test('V5 给 true 但没自证伪 → E_R4_NO_FALSIFICATION', () => {
  const p = proposal();
  const v = verdictFor(p, { falsification: '' });
  const r = lib.validateVerdict(v, p);
  assert.ok(codes(r).includes('E_R4_NO_FALSIFICATION'));
});

test('V6 没覆盖全部证据锚 → E_EVIDENCE_NOT_COVERED', () => {
  const p = proposal();
  const v = verdictFor(p, { evidence: ['raw:raw_1'] });
  const r = lib.validateVerdict(v, p);
  assert.ok(codes(r).includes('E_EVIDENCE_NOT_COVERED'));
});

test('V7 先看自评后看证据（顺序倒）→ E_R1_ORDER', () => {
  const p = proposal();
  const v = verdictFor(p, { readingOrder: ['proposal_self_assessment', 'evidence'] });
  const r = lib.validateVerdict(v, p);
  assert.ok(codes(r).includes('E_R1_ORDER'));
});

test('V8 结论绑定的是另一份提案 → E_DIGEST_MISMATCH', () => {
  const p = proposal();
  const other = proposal({ summary: '另一件事' });
  const r = lib.validateVerdict(verdictFor(other), p);
  assert.ok(codes(r).includes('E_DIGEST_MISMATCH'));
});

test('V9 shouldRefine=false → reject（明确不沉淀）', () => {
  const p = proposal();
  const r = lib.validateVerdict(verdictFor(p, { shouldRefine: false }), p);
  assert.strictEqual(r.decision, 'reject');
});

test('V10 shouldRefine=unverified → unverified，不算通过', () => {
  const p = proposal();
  const r = lib.validateVerdict(verdictFor(p, { shouldRefine: 'unverified' }), p);
  assert.strictEqual(r.decision, 'unverified');
});

test('V11 提案无证据却给 true → E_NO_EVIDENCE_FOR_TRUE', () => {
  const p = proposal({ evidence: [] });
  const v = verdictFor(p, { evidence: [] });
  const r = lib.validateVerdict(v, p);
  assert.ok(codes(r).includes('E_NO_EVIDENCE_FOR_TRUE'));
});

test('V12 提案未声明 proposer.model → E_NO_PROPOSER_MODEL（禁止默认身份）', () => {
  const p = proposal();
  delete p.proposer;
  const v = verdictFor(p);
  const r = lib.validateVerdict(v, p);
  assert.ok(codes(r).includes('E_NO_PROPOSER_MODEL'));
});

// ── refine.js 接线（shadow / enforce） ──────────────────

const ENV_BASE = {
  ...process.env,
  CSB_REFINE_HISTORY: path.join(TMP, 'h.jsonl'),
  CSB_REFINE_UNDO: path.join(TMP, 'undo'),
  CSB_MEMORY_DIR: path.join(TMP, 'mem'),
  CSB_REFINE_EXPERIENCE_DIR: path.join(TMP, 'exp'),
  CSB_REFINE_RAW_DIR: path.join(TMP, 'raw'),
};
fs.mkdirSync(ENV_BASE.CSB_MEMORY_DIR, { recursive: true });
fs.mkdirSync(ENV_BASE.CSB_REFINE_RAW_DIR, { recursive: true });

function runRefine(args, ev, envExtra = {}) {
  const inputFile = path.join(TMP, `ev-${crypto.randomBytes(3).toString('hex')}.json`);
  fs.writeFileSync(inputFile, JSON.stringify(ev));
  const r = spawnSync(process.execPath, [REFINE, ...args, '--input', inputFile], {
    env: { ...ENV_BASE, ...envExtra },
    encoding: 'utf8',
  });
  let out = null;
  try { out = JSON.parse(r.stdout || r.stderr); } catch { /* 保留原文 */ }
  return { code: r.status, out, stdout: r.stdout, stderr: r.stderr };
}

function histLast() {
  const lines = fs.readFileSync(ENV_BASE.CSB_REFINE_HISTORY, 'utf8').trim().split('\n');
  return JSON.parse(lines[lines.length - 1]);
}

test('I1 shadow（默认）无评审 → 照常落盘，history 记 status=missing', () => {
  const ev = proposal({ edits: [{ action: 'create', kind: 'memory', agent: 'ruolan', id: 'mem_s1', title: 't', content: 'c' }] });
  const r = runRefine(['--apply'], ev);
  assert.strictEqual(r.code, 0, r.stderr);
  assert.strictEqual(r.out.review.mode, 'shadow');
  assert.strictEqual(r.out.review.status, 'missing');
  assert.strictEqual(histLast().review.status, 'missing');
});

test('I2 enforce + 无评审 → E_REVIEW_BLOCKED，不落盘', () => {
  const ev = proposal({ edits: [{ action: 'create', kind: 'memory', agent: 'ruolan', id: 'mem_s2', title: 't', content: 'c' }] });
  const r = runRefine(['--apply'], ev, { CSB_REFINE_REVIEW_MODE: 'enforce' });
  assert.strictEqual(r.code, 1);
  assert.ok(JSON.stringify(r.out.errors).includes('E_REVIEW_BLOCKED'));
  const file = path.join(ENV_BASE.CSB_MEMORY_DIR, 'ruolan.md');
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  assert.ok(!text.includes('mem_s2'), '被拦时不得写入');
});

test('I3 enforce + 合格异构评审 → 落盘，history 记 pass', () => {
  const ev = proposal({ edits: [{ action: 'create', kind: 'memory', agent: 'ruolan', id: 'mem_s3', title: 't', content: 'c' }] });
  const v = verdictFor(ev);
  const vf = path.join(TMP, 'v3.json');
  fs.writeFileSync(vf, JSON.stringify(v));
  const r = runRefine(['--apply', '--review', vf], ev, { CSB_REFINE_REVIEW_MODE: 'enforce' });
  assert.strictEqual(r.code, 0, r.stderr);
  assert.strictEqual(r.out.review.status, 'pass');
  assert.strictEqual(histLast().review.verifier.model, 'claude-sonnet-4');
});

test('I4 enforce + 同模型自评 → 拒绝，且错误码可读', () => {
  const ev = proposal({ edits: [{ action: 'create', kind: 'memory', agent: 'ruolan', id: 'mem_s4', title: 't', content: 'c' }] });
  const v = verdictFor(ev);
  v.verifier.model = 'deepseek/deepseek-flash';
  v.verifier.signature = lib.signVerdict(v, PRIV_PEM);
  const vf = path.join(TMP, 'v4.json');
  fs.writeFileSync(vf, JSON.stringify(v));
  const r = runRefine(['--apply', '--review', vf], ev, { CSB_REFINE_REVIEW_MODE: 'enforce' });
  assert.strictEqual(r.code, 1);
  assert.ok(JSON.stringify(r.out).includes('E_SAME_MODEL'));
});

test('I5 dry-run 显示评审状态但不落盘', () => {
  const ev = proposal({ edits: [{ action: 'create', kind: 'memory', agent: 'ruolan', id: 'mem_s5', title: 't', content: 'c' }] });
  const r = runRefine(['--dry-run'], ev, { CSB_REFINE_REVIEW_MODE: 'enforce' });
  assert.strictEqual(r.code, 0, r.stderr);
  assert.strictEqual(r.out.review.status, 'missing');
  const file = path.join(ENV_BASE.CSB_MEMORY_DIR, 'ruolan.md');
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  assert.ok(!text.includes('mem_s5'));
});

console.log(`\n结果: ${passed} passed, ${failed} failed\n`);
fs.rmSync(TMP, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
