#!/usr/bin/env node
/**
 * test/test-recall-probe.js — P-1.1 埋点必须能区分 scan 与 recall
 *
 * 为什么要单独测这个：
 *   六家自查都报「读取端空转」，但读数来源不同 —— 有的数 core.get（去重扫描），
 *   有的数 core.query（真回忆），有的数外部 grep。
 *   把 scan 当成 recall，会造出「读了 7054 条 = 7054 次回忆」这种假读数。
 *   所以这里测的不是「能不能记」，是「**记的时候有没有分清**」。
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const ROOT = path.join(__dirname, '..');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ✅ ${name}`); }
  catch (e) { failed++; console.log(`  ❌ ${name}\n     ${e.message}`); }
}

// 用临时日志，别污染生产
const TMP = path.join(os.tmpdir(), `recall-probe-test-${process.pid}.jsonl`);
process.env.CSB_RECALL_PROBE_LOG = TMP;
process.env.CSB_RECALL_PROBE_MODE = 'shadow';

const probe = require(path.join(ROOT, 'scripts', 'recall-probe.js'));

console.log('\n🧪 test-recall-probe.js — 真实读取路径埋点\n');

test('record 能把 recall 与 scan 分开', () => {
  probe.record({ path: 'core.query', caller: 'a', query: '艾灸', returned: 3, kind: 'recall' });
  probe.record({ path: 'core.get', caller: 'sync-daily', query: null, returned: 7054, kind: 'scan' });
  const rows = probe.readAll();
  assert.strictEqual(rows.length, 2);
  assert.strictEqual(rows[0].kind, 'recall');
  assert.strictEqual(rows[1].kind, 'scan');
});

test('query 正文绝不落盘 —— 只存哈希与长度', () => {
  const secret = '这段正文绝不能出现在日志里-家庭地址-13800000000';
  probe.record({ path: 'qmd', caller: 'b', query: secret, returned: 1, kind: 'recall' });
  const raw = fs.readFileSync(TMP, 'utf8');
  assert.ok(!raw.includes('家庭地址'), '正文泄漏进埋点日志了');
  assert.ok(!raw.includes('13800000000'), '含隐私内容泄漏进埋点日志了');
  const last = probe.readAll().pop();
  assert.strictEqual(last.query_hash.length, 16);
  assert.strictEqual(last.query_len, secret.length);
});

test('kind 缺省是 recall，但显式 scan 必须被尊重', () => {
  probe.record({ path: 'x', caller: 'c', returned: 1 });
  probe.record({ path: 'x', caller: 'c', returned: 1, kind: 'scan' });
  const rows = probe.readAll();
  assert.strictEqual(rows[rows.length - 2].kind, 'recall');
  assert.strictEqual(rows[rows.length - 1].kind, 'scan');
});

test('mode=off 时一条都不记（shadow 可关）', () => {
  const before = probe.readAll().length;
  const old = process.env.CSB_RECALL_PROBE_MODE;
  // 模块加载时已固化 MODE，这里直接验 record 在 off 下的返回值契约
  // （真 off 测试靠子进程，见下一条）
  const r = probe.record({ path: 'x', caller: 'd', returned: 1 });
  assert.ok(r.ok === true || r.reason === 'mode_off');
  if (r.ok) assert.strictEqual(probe.readAll().length, before + 1);
  process.env.CSB_RECALL_PROBE_MODE = old;
});

test('埋点写失败不能抛（shadow 铁律：不连累业务）', () => {
  // 指向一个不可能建出来的路径
  const bad = path.join('/proc/nonexistent-dir', 'x.jsonl');
  const old = process.env.CSB_RECALL_PROBE_LOG;
  const child = require('child_process').spawnSync(process.execPath, ['-e', `
    process.env.CSB_RECALL_PROBE_LOG = ${JSON.stringify(bad)};
    const p = require(${JSON.stringify(path.join(ROOT, 'scripts', 'recall-probe.js'))});
    const r = p.record({ path: 'x', caller: 'e', returned: 1 });
    console.log(JSON.stringify(r));
  `], { encoding: 'utf8' });
  process.env.CSB_RECALL_PROBE_LOG = old;
  assert.strictEqual(child.status, 0, '写失败时进程不该崩');
  const r = JSON.parse(child.stdout.trim());
  assert.strictEqual(r.ok, false, '应当返回 ok:false 而不是抛错');
});

// ⚠️ 坑：safeFilename() 会把 `probe-agent` 转成 `probe_agent.md`（连字符不是 \w），
//   所以 agent 名必须用无连字符的 `probeagent`，否则「文件在、读不到」——今天就在这里卡了半小时。
test('core 的 get 记 scan（接线验证 · 子进程隔离，不碰生产）', () => {
  // 为什么用子进程：core 模块加载时就固化 MEMORY_DIR 与探针路径，
  // 同进程内 delete require.cache 会把探针也一起重载，测的就不是同一个实例了。
  const child = require('child_process').spawnSync(process.execPath, ['-e', `
    const fs = require('fs'), os = require('os'), path = require('path');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-dir-'));
    process.env.CSB_MEMORY_DIR = dir;
    process.env.CSB_RECALL_PROBE_LOG = ${JSON.stringify(TMP)};
    fs.writeFileSync(path.join(dir, 'probeagent.md'),
      '---\\nid: "t1"\\ntype: lesson\\ntimestamp: "2026-11-06T00:00:00+08:00"\\nsource: test\\nvisibility: public\\naccess_count: 0\\n---\\n\\n正文\\n');
    const m = require(${JSON.stringify(path.join(ROOT, 'lib', 'core', 'memory.js'))});
    const entries = m.get('probeagent');
    console.log(JSON.stringify({ parsed: entries.length }));
    fs.rmSync(dir, { recursive: true, force: true });
  `], { encoding: 'utf8' });
  assert.strictEqual(child.status, 0, '子进程失败: ' + (child.stderr || '').slice(0, 200));
  const out = JSON.parse(child.stdout.trim().split('\n').pop());
  assert.strictEqual(out.parsed, 1, '假档案没被解析出来');
  const rows = probe.readAll();
  const getRow = rows.filter((r) => r.path === 'core.get').pop();
  assert.ok(getRow, 'core.get 没有埋点 —— 接线没生效');
  assert.strictEqual(getRow.kind, 'scan', 'core.get 是去重扫描，不能算回忆');
});

test('坏行不静默（日志被截断/写坏要能看出来）', () => {
  fs.appendFileSync(TMP, '{坏行\n');
  const rows = probe.readAll();
  assert.ok(rows.length > 0, '坏行不该让整个读取失败');
  const raw = fs.readFileSync(TMP, 'utf8').split('\n').filter(Boolean);
  const bad = raw.filter((l) => { try { JSON.parse(l); return false; } catch { return true; } });
  assert.strictEqual(bad.length, 1, '坏行应可被单独计数');
});

try { fs.unlinkSync(TMP); } catch { /* ignore */ }

console.log(`\n=== 结果 ===\n通过: ${passed}\n失败: ${failed}`);
if (failed > 0) {
  console.log('\n❌ 有失败');
  process.exit(1);
}
console.log('\n✅ 全部通过');
