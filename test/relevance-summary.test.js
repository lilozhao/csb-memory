/**
 * relevance-summary.test.js — W6 相关性摘要注入验收
 * 运行：node test/relevance-summary.test.js
 *
 * 提案验收两条必须能红：
 *   ① 同一状态不同 goal → 渲染不同
 *   ② 指纹相同 → 不重复注入
 * 另加：48 词预算、排序可解释、截断要标出来。
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');

const lib = require('../lib/relevance-summary');
const CLI = path.join(__dirname, '..', 'scripts', 'refine-context.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'csb-ctx-'));

let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ✅ ${name}`); }
  catch (e) { failed++; console.log(`  ❌ ${name}\n     ${e.message}`); }
}

function isoDaysAgo(d) { return new Date(Date.now() - d * 86400000).toISOString(); }

const ENTRIES = [
  { id: 'r1', ts: isoDaysAgo(0), content: '今天把 W6 相关性摘要的排序口径写进代码，goal 权重 3.0' },
  { id: 'r2', ts: isoDaysAgo(1), content: '远程镜像推送又失败，gogs-pub 远端写成了 lilozhao11' },
  { id: 'r3', ts: isoDaysAgo(2), content: '中医课的经络笔记整理完了，足太阴脾经条文' },
  { id: 'r4', ts: isoDaysAgo(3), content: '回帖预检 mention_real_user 会拦 user@host 形态' },
  { id: 'r5', ts: isoDaysAgo(10), content: '镜像推送的老问题：三层排查网络/鉴权/仓存在' },
];

console.log('\n=== W6 相关性摘要验收 ===\n');

// ── 排序层 ──────────────────────────────────────────────

test('S1 goal 全命中把最旧的一条顶到第一（权重 3.0 生效）', () => {
  // 只有 r5 含「仓存在 / 鉴权」→ 无新鲜度权重也靠 3.0 拿第一
  const { scored } = lib.rankCandidates(ENTRIES, '仓存在 鉴权');
  const top = scored[0];
  assert.strictEqual(top.id, 'r5', `期望 r5 排第一，实际 ${top.id}`);
  assert.strictEqual(top.goalScore, 3.0);
  assert.strictEqual(top.recencyScore, 0, 'r5 是第 5 条，无新鲜度权重');
});

test('S1b 新鲜度可以压过部分命中（权重设计如此，不是 bug）', () => {
  // r2 第 2 条(1.667) + 部分命中 → 可能超过 r5 的全命中(3.0)，这是有意的取舍
  const { scored } = lib.rankCandidates(ENTRIES, '镜像推送 仓存在 鉴权');
  const r5 = scored.find((s) => s.id === 'r5');
  assert.ok(r5.score >= 3.0, `r5 全命中应 ≥3.0，实际 ${r5.score}`);
  assert.ok(scored.slice(0, 2).some((s) => s.id === 'r5'), 'r5 应在头两名内');
});

test('S2 无目标词时退回纯新鲜度（最近第 1 条胜出）', () => {
  const { scored } = lib.rankCandidates(ENTRIES, '完全无关的词汇xyz');
  assert.strictEqual(scored[0].id, 'r1');
  assert.strictEqual(scored[0].goalScore, 0, '不该被单字虚词骗出命中');
  assert.strictEqual(scored[0].recencyScore, 2.0);
});

test('S2b 中文按二元组切分，虚词不再骗命中', () => {
  assert.deepStrictEqual(lib.tokenize('鉴权'), ['鉴权']);
  assert.deepStrictEqual(lib.tokenize('镜'), ['镜'], '单字兜底');
  assert.strictEqual(lib.goalOverlap(lib.tokenize('的'), lib.tokenize('这是一条带的内容')), 0);
});

test('S3 最近 4 条权重按 2.0 → 1.0 递减', () => {
  const { scored } = lib.rankCandidates(ENTRIES, '');
  const weights = scored.filter((s) => s.rank < 4).sort((a, b) => a.rank - b.rank).map((s) => s.recencyScore);
  assert.deepStrictEqual(weights, [2, 1.667, 1.333, 1]);
});

test('S4 第 5 条以后没有新鲜度权重（但 goal 命中仍可进）', () => {
  const { scored } = lib.rankCandidates(ENTRIES, '');
  const r5 = scored.find((s) => s.id === 'r5');
  assert.strictEqual(r5.recencyScore, 0);
  assert.strictEqual(r5.score, 0);
});

test('S2c cron 任务提示与命令串不进摘要（实测踩到）', () => {
  const rows = [
    { id: 'cron1', ts: isoDaysAgo(0), content: '[cron:abc 📄 日志提取] 执行日志结构化提取：node /home/x/y.js' },
    { id: 'cmd1', ts: isoDaysAgo(1), content: 'node /home/node/.openclaw/workspace/tools/x.js' },
    { id: 'real1', ts: isoDaysAgo(2), content: '触发器状态机六项体检写完了' },
  ];
  const s = lib.buildSummary(rows, { goal: '日志 提取 触发器' });
  const ids = s.picked.map((p) => p.id);
  assert.ok(!ids.includes('cron1'), 'cron 提示不该入选');
  assert.ok(!ids.includes('cmd1'), '命令串不该入选');
  assert.ok(ids.includes('real1'));
  assert.deepStrictEqual(s.skipped.map((x) => x.reason).sort(), ['command_blob', 'cron_prompt']);
});

// ── 预算层 ──────────────────────────────────────────────

test('S5 摘要不超过 48 词', () => {
  const many = Array.from({ length: 40 }, (_, i) => ({
    id: `m${i}`, ts: isoDaysAgo(i % 5), content: '这是一条足够长的记忆内容用来占满预算用来测试截断行为是否正确处理',
  }));
  const s = lib.buildSummary(many, { goal: '' });
  assert.ok(s.words <= 48, `实际 ${s.words} 词`);
  assert.strictEqual(s.maxWords, 48);
});

test('S6 截断时打标记（不许悄悄砍）', () => {
  const one = [{ id: 'long', ts: isoDaysAgo(0), content: '很长的内容'.repeat(30) }];
  const s = lib.buildSummary(one, { goal: '', maxWords: 20 });
  assert.strictEqual(s.truncated, true);
  assert.ok(s.text.endsWith('…'), `应以省略号结尾，实际：${s.text.slice(-6)}`);
  assert.ok(s.words <= 20, `实际 ${s.words}`);
});

test('S7 自定义 maxWords 生效', () => {
  const s = lib.buildSummary(ENTRIES, { goal: '', maxWords: 10 });
  assert.ok(s.words <= 10);
  assert.strictEqual(s.maxWords, 10);
});

// ── 提案验收两条 ───────────────────────────────────────

test('A1 同一状态、不同 goal → 摘要不同（提案验收①）', () => {
  const a = lib.buildSummary(ENTRIES, { goal: '镜像推送 鉴权' });
  const b = lib.buildSummary(ENTRIES, { goal: '中医 经络 脾经' });
  assert.notStrictEqual(a.text, b.text);
  assert.notStrictEqual(a.fp, b.fp, 'goal 变了指纹就该变');
  assert.ok(a.picked.some((p) => p.id === 'r5' || p.id === 'r2'));
  assert.ok(b.picked.some((p) => p.id === 'r3'), `中医目标该选中 r3，实际 ${b.picked.map((p) => p.id)}`);
});

test('A2 同 goal 同状态 → 指纹相同（可判重）', () => {
  const a = lib.buildSummary(ENTRIES, { goal: '镜像推送' });
  const b = lib.buildSummary(ENTRIES, { goal: '镜像推送' });
  assert.strictEqual(a.fp, b.fp);
  assert.strictEqual(a.text, b.text);
});

test('A3 状态变化（新增一条）→ 指纹变', () => {
  const a = lib.buildSummary(ENTRIES, { goal: '镜像推送' });
  const b = lib.buildSummary([...ENTRIES, { id: 'r6', ts: isoDaysAgo(0), content: '新加一条' }], { goal: '镜像推送' });
  assert.notStrictEqual(a.fp, b.fp);
});

test('A4 每条都有可解释的 score 拆分', () => {
  const s = lib.buildSummary(ENTRIES, { goal: '镜像' });
  for (const p of s.picked) {
    assert.strictEqual(typeof p.score, 'number');
    assert.strictEqual(typeof p.goalScore, 'number');
    assert.strictEqual(typeof p.recencyScore, 'number');
    assert.ok(Math.abs(p.score - (p.goalScore + p.recencyScore)) < 0.01);
  }
});

// ── CLI 层：指纹去重 ───────────────────────────────────

function writeState(name, rows) {
  const f = path.join(TMP, `${name}.jsonl`);
  fs.writeFileSync(f, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return f;
}

let stateSeq = 0;
function run(args, extraEnv = {}) {
  // 每个用例独立指纹账本，否则前一个用例写下的 fp 会污染后一个用例的判重
  const statePath = extraEnv.CSB_CONTEXT_STATE || path.join(TMP, `ctx-state-${++stateSeq}.json`);
  const r = spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    env: { ...process.env, CSB_CONTEXT_STATE: statePath, ...extraEnv },
  });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* 文本模式 */ }
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, json };
}

test('C1 首次注入 → status=injected，exit 0', () => {
  const f = writeState('c1', ENTRIES);
  const r = run(['--goal', '镜像推送', '--state', f, '--json']);
  assert.strictEqual(r.code, 0, r.stderr);
  assert.strictEqual(r.json.status, 'injected');
  assert.ok(r.json.text.length > 0);
});

test('C2 同 goal 同状态再跑 → status=skipped，exit 3（提案验收②）', () => {
  const f = writeState('c2', ENTRIES);
  const shared = path.join(TMP, 'ctx-c2.json');
  const first = run(['--goal', '镜像推送', '--state', f, '--json'], { CSB_CONTEXT_STATE: shared });
  assert.strictEqual(first.code, 0);
  const second = run(['--goal', '镜像推送', '--state', f, '--json'], { CSB_CONTEXT_STATE: shared });
  assert.strictEqual(second.code, 3, '指纹相同应以 exit 3 表示跳过');
  assert.strictEqual(second.json.status, 'skipped');
  assert.match(second.json.reason, /重复注入/);
});

test('C3 换 goal → 重新注入（不被指纹误挡）', () => {
  const f = writeState('c3', ENTRIES);
  const shared = path.join(TMP, 'ctx-c3.json');
  run(['--goal', '镜像推送', '--state', f, '--json'], { CSB_CONTEXT_STATE: shared });
  const r = run(['--goal', '中医经络', '--state', f, '--json'], { CSB_CONTEXT_STATE: shared });
  assert.strictEqual(r.code, 0);
  assert.strictEqual(r.json.status, 'injected');
});

test('C4 --force 忽略指纹', () => {
  const f = writeState('c4', ENTRIES);
  const shared = path.join(TMP, 'ctx-c4.json');
  run(['--goal', '镜像推送', '--state', f, '--json'], { CSB_CONTEXT_STATE: shared });
  const r = run(['--goal', '镜像推送', '--state', f, '--json', '--force'], { CSB_CONTEXT_STATE: shared });
  assert.strictEqual(r.code, 0);
  assert.strictEqual(r.json.status, 'injected');
});

test('C5 --peek 只预览不落指纹（不污染后续判重）', () => {
  const f = writeState('c5', ENTRIES);
  const shared = path.join(TMP, 'ctx-c5.json');
  const p = run(['--goal', '镜像推送', '--state', f, '--json', '--peek'], { CSB_CONTEXT_STATE: shared });
  assert.strictEqual(p.json.status, 'would_inject');
  assert.ok(!fs.existsSync(shared), 'peek 不该建指纹账本');
  const real = run(['--goal', '镜像推送', '--state', f, '--json'], { CSB_CONTEXT_STATE: shared });
  assert.strictEqual(real.json.status, 'injected', 'peek 不该写指纹');
});

test('C6 状态文件变化 → 重新注入', () => {
  const f = writeState('c6', ENTRIES);
  const shared = path.join(TMP, 'ctx-c6.json');
  run(['--goal', '镜像推送', '--state', f, '--json'], { CSB_CONTEXT_STATE: shared });
  const f2 = writeState('c6b', [...ENTRIES, { id: 'new', ts: isoDaysAgo(0), content: '镜像推送 新事故' }]);
  const r = run(['--goal', '镜像推送', '--state', f2, '--json'], { CSB_CONTEXT_STATE: shared });
  assert.strictEqual(r.json.status, 'injected');
});

test('C7 缺 --goal → exit 2', () => {
  const r = run(['--json']);
  assert.strictEqual(r.code, 2);
});

test('C8 读不到状态文件 → exit 2', () => {
  const r = run(['--goal', 'x', '--state', path.join(TMP, 'nope.jsonl'), '--json']);
  assert.strictEqual(r.code, 2);
});

console.log(`\n结果: ${passed} passed, ${failed} failed\n`);
fs.rmSync(TMP, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
