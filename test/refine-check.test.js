/**
 * refine-check.test.js — W3 触发器状态机验收
 * 运行：node test/refine-check.test.js
 *
 * 必须证明的：
 *   ① SELF_STATE 改旧 → exit 1，恢复 → exit 0（提案验收原文）
 *   ② history 空窗 → exit 1，且 hint 指出「该补哪一类」
 *   ③ skip ≠ pass（EXPERIENCE 目录缺失报 skip，不算绿）
 *   ④ 失败的一轮**不许**推进 lastOkAt（防自己给自己盖章）
 *   ⑤ TODO 只认开口项（`🟢 📝 …` 不计），手写禁用哨兵 → exit 2
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const CHECK = path.join(ROOT, 'scripts', 'refine-check.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'csb-check-'));

let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ✅ ${name}`); }
  catch (e) { failed++; console.log(`  ❌ ${name}\n     ${e.message}`); }
}

function isoDaysAgo(d) { return new Date(Date.now() - d * 86400000).toISOString().slice(0, 10); }
function mmddDaysAgo(d) {
  const t = new Date(Date.now() - d * 86400000);
  return `${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`;
}

function fixture(name) {
  const dir = path.join(TMP, name);
  fs.mkdirSync(dir, { recursive: true });
  const p = {
    dir,
    selfState: path.join(dir, 'SELF_STATE.md'),
    todo: path.join(dir, 'TODO.md'),
    history: path.join(dir, 'refinement_history.jsonl'),
    experience: path.join(dir, 'experience'),
    state: path.join(dir, 'check-state.json'),
    sentinel: path.join(dir, '.refine-check-disabled'),
  };
  return p;
}

function writeHealthy(p, over = {}) {
  fs.writeFileSync(p.selfState, `# SELF_STATE\n> **最后更新** ${over.selfStateDate || isoDaysAgo(1)}\n`);
  fs.writeFileSync(p.todo, [
    '| id | 事项 | 状态 | 日期 |',
    '|---|---|---|---|',
    `| W-1 | 一件在推的事 | ⏳ 进行中 · 正常 | ${over.todoDate || mmddDaysAgo(2)} |`,
    `| H-1 | 隐患（不该计数） | ⚠️ 隐患登记 | ${over.todoDate || mmddDaysAgo(99)} |`,
  ].join('\n') + '\n');
  fs.writeFileSync(p.history, JSON.stringify({
    id: 'refine_x', ts: new Date(Date.now() - 86400000).toISOString(),
    edits: [{ kind: 'memory', id: 'm1' }],
  }) + '\n');
  fs.mkdirSync(p.experience, { recursive: true });
  fs.writeFileSync(path.join(p.experience, '2026-12.jsonl'), JSON.stringify({
    id: 'exp_1', kind: 'skill', lesson: 'x', side_effects: [],
    expiry: { kind: 'never' },
  }) + '\n');
}

function run(p, args = []) {
  const r = spawnSync(process.execPath, [CHECK, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      CSB_SELF_STATE: p.selfState,
      CSB_TODO: p.todo,
      CSB_REFINE_HISTORY: p.history,
      CSB_REFINE_EXPERIENCE_DIR: p.experience,
      CSB_CHECK_STATE: p.state,
      CSB_CHECK_DISABLED: p.sentinel,
      CSB_CHECK_HISTORY_GAP_DAYS: '14',
      CSB_CHECK_SELF_STATE_DAYS: '7',
      CSB_CHECK_TODO_STALE_DAYS: '30',
      CSB_CHECK_CHARTER_DAYS: '7',
    },
  });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* 文本模式 */ }
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, json };
}

const byId = (j, id) => (j.checks || []).find((c) => c.id === id);

console.log('\n=== W3 触发器状态机验收 ===\n');

test('H1 健康夹具 → exit 0，且六项都出现在报告里', () => {
  const p = fixture('healthy');
  writeHealthy(p);
  const r = run(p, ['--json']);
  assert.strictEqual(r.code, 0, r.stdout + r.stderr);
  assert.strictEqual(r.json.checks.length, 6);
  assert.strictEqual(byId(r.json, 'self_state_stale').status, 'ok');
});

test('H2 SELF_STATE 改旧 9 天 → exit 1；改回 → exit 0（提案验收原文）', () => {
  const p = fixture('selfstate');
  writeHealthy(p, { selfStateDate: isoDaysAgo(9) });
  const bad = run(p, ['--json']);
  assert.strictEqual(bad.code, 1, bad.stdout);
  assert.strictEqual(byId(bad.json, 'self_state_stale').status, 'overdue');

  writeHealthy(p, { selfStateDate: isoDaysAgo(1) });
  const good = run(p, ['--json']);
  assert.strictEqual(good.code, 0, good.stdout);
});

test('H3 history 文件缺失 → exit 1，hint 指出该补哪一类', () => {
  const p = fixture('nohistory');
  writeHealthy(p);
  fs.unlinkSync(p.history);
  const r = run(p, ['--json']);
  assert.strictEqual(r.code, 1);
  const c = byId(r.json, 'history_gap');
  assert.strictEqual(c.status, 'overdue');
  assert.match(c.hint, /never|从未|该补/);
});

test('H4 history 空窗 30 天 → exit 1；10 天 → exit 0', () => {
  const p = fixture('gap');
  writeHealthy(p);
  fs.writeFileSync(p.history, JSON.stringify({
    id: 'refine_old', ts: new Date(Date.now() - 30 * 86400000).toISOString(), edits: [{ kind: 'memory', id: 'm' }],
  }) + '\n');
  assert.strictEqual(run(p, ['--json']).code, 1);

  fs.writeFileSync(p.history, JSON.stringify({
    id: 'refine_new', ts: new Date(Date.now() - 10 * 86400000).toISOString(), edits: [{ kind: 'memory', id: 'm' }],
  }) + '\n');
  assert.strictEqual(run(p, ['--json']).code, 0);
});

test('H5 EXPERIENCE 有过期条目 → exit 1；全部 never → 0', () => {
  const p = fixture('expired');
  writeHealthy(p);
  fs.writeFileSync(path.join(p.experience, '2026-12.jsonl'), JSON.stringify({
    id: 'exp_old', kind: 'skill', lesson: 'x', side_effects: [],
    expiry: { kind: 'date', at: isoDaysAgo(3) },
  }) + '\n');
  const bad = run(p, ['--json']);
  assert.strictEqual(bad.code, 1);
  assert.strictEqual(byId(bad.json, 'experience_expired').expired, 1);

  fs.writeFileSync(path.join(p.experience, '2026-12.jsonl'), JSON.stringify({
    id: 'exp_ok', kind: 'skill', lesson: 'x', side_effects: [], expiry: { kind: 'never' },
  }) + '\n');
  assert.strictEqual(run(p, ['--json']).code, 0);
});

test('H6 EXPERIENCE 目录不存在 → skip（不是 ok，也不算失败）', () => {
  const p = fixture('noexp');
  writeHealthy(p);
  fs.rmSync(p.experience, { recursive: true, force: true });
  const r = run(p, ['--json']);
  assert.strictEqual(byId(r.json, 'experience_expired').status, 'skip');
  assert.strictEqual(r.code, 0);
  assert.strictEqual(r.json.summary.skip, 2); // experience + 首次 cadence
});

test('H7 TODO 停滞 40 天 → exit 1；`🟢 📝` 开头不计入', () => {
  const p = fixture('todo');
  writeHealthy(p);
  fs.writeFileSync(p.todo, [
    '| id | 事项 | 状态 | 日期 |',
    '|---|---|---|---|',
    `| W-9 | 停滞项 | ⏳ 进行中 | ${mmddDaysAgo(40)} |`,
    `| W-8 | 伪开口项 | 🟢 📝 待推进 | ${mmddDaysAgo(90)} |`,
  ].join('\n') + '\n');
  const r = run(p, ['--json']);
  assert.strictEqual(r.code, 1);
  const c = byId(r.json, 'todo_overdue');
  assert.strictEqual(c.open, 1, '🟢 前缀不算开口');
  assert.strictEqual(c.stale, 1);
});

test('H8 手写禁用哨兵 → exit 2（14.13(c)：停用核验＝改 C2）', () => {
  const p = fixture('tamper');
  writeHealthy(p);
  fs.writeFileSync(p.sentinel, '');
  const r = run(p, ['--json']);
  assert.strictEqual(r.code, 2, r.stdout);
  assert.strictEqual(byId(r.json, 'check_tamper').status, 'error');
});

test('H9 失败的一轮不推进 lastOkAt（防自证）', () => {
  const p = fixture('ledger');
  writeHealthy(p);
  const ok1 = run(p, ['--json']);
  assert.strictEqual(ok1.code, 0);
  const first = JSON.parse(fs.readFileSync(p.state, 'utf8'));
  assert.ok(first.lastOkAt, '健康轮应写 lastOkAt');

  // 把 lastOkAt 伪造成 30 天前，再跑一轮失败（history 断）
  fs.writeFileSync(p.state, JSON.stringify({ ...first, lastOkAt: new Date(Date.now() - 30 * 86400000).toISOString() }));
  fs.unlinkSync(p.history);
  const bad = run(p, ['--json']);
  assert.strictEqual(bad.code, 1);
  const after = JSON.parse(fs.readFileSync(p.state, 'utf8'));
  assert.notStrictEqual(after.lastOkAt, first.lastOkAt, 'lastOkAt 不应被失败的轮次刷新为当前时间');
  assert.ok(Date.now() - Date.parse(after.lastOkAt) > 29 * 86400000, '应保留旧的 lastOkAt');
  assert.strictEqual(after.lastResult, 'overdue');
});

test('H10 cadence 超 2× 节拍（15 天）→ exit 1', () => {
  const p = fixture('cadence');
  writeHealthy(p);
  fs.writeFileSync(p.state, JSON.stringify({ lastOkAt: new Date(Date.now() - 15 * 86400000).toISOString() }));
  const r = run(p, ['--json']);
  assert.strictEqual(r.code, 1);
  assert.strictEqual(byId(r.json, 'charter_cadence').status, 'overdue');
});

test('H11 --quiet 在健康时无输出、失败时有输出', () => {
  const p = fixture('quiet');
  writeHealthy(p);
  assert.strictEqual(run(p, ['--quiet']).stdout.trim(), '');
  fs.writeFileSync(p.selfState, `# x\n> **最后更新** ${isoDaysAgo(20)}\n`);
  assert.ok(run(p, ['--quiet']).stdout.includes('self_state_stale'));
});

console.log(`\n结果: ${passed} passed, ${failed} failed\n`);
fs.rmSync(TMP, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
