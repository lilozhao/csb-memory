#!/usr/bin/env node
/**
 * evolution-concurrent.test.js — P0 并发回归（灼评 F-12 修复验证）
 *
 * 判据（假红假绿同价）：
 *   A) 控制组：无锁读-算-写并发 → 哈希链必须分叉（证明 verifyEvolution 能红，不是常绿校验器）
 *   B) 修复组：appendEvolution（带文件锁）3 进程×8 条 → 24 条全唯一、链完整 valid
 */
const test = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const RAW = path.join(__dirname, '..', 'lib', 'raw', 'raw.js');

// 子进程脚本：同目录并发追加
const CHILD_LOCKED = `
const raw = require(${JSON.stringify(RAW)});
raw.setRawDir(${JSON.stringify('RAWDIR')});
for (let i = 0; i < 8; i++) {
  raw.appendEvolution({ id: 'c' + process.pid + '_' + i, action: 'test', outcome: 'ok' });
}
console.log('done');
`;

// 控制组子进程：故意绕过锁，复刻旧实现（读尾→算→裸 append，无锁无 fsync）
const CHILD_UNLOCKED = `
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const dir = ${JSON.stringify('RAWDIR')};
const f = path.join(dir, 'raw-evolution.jsonl');
const wait = (ms) => { const b = new Int32Array(new SharedArrayBuffer(4)); Atomics.wait(b, 0, 0, ms); };
for (let i = 0; i < 8; i++) {
  const existing = fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\\n').filter(Boolean) : [];
  const prev = existing.length ? JSON.parse(existing[existing.length - 1]).hash : 'GENESIS';
  wait(30 + Math.floor(Math.random() * 60)); // 拉开竞态窗口：控制组要证明窗口存在，不赌调度运气
  const body = { id: 'u' + process.pid + '_' + i, action: 'test', outcome: 'ok', ts: new Date().toISOString(), prev_hash: prev };
  const hash = crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex');
  fs.appendFileSync(f, JSON.stringify({ ...body, hash }) + '\\n');
}
console.log('done');
`;

function runConcurrent(childScript, dir, n = 3) {
  const script = childScript.replaceAll('RAWDIR', dir.replaceAll('\\', '\\\\'));
  const tmpScript = path.join(dir, '_child.js');
  fs.writeFileSync(tmpScript, script);
  // [关键] 真并发：三个子进程同时 spawn（先前用 execFileSync 循环 = 排队执行 = 测了个寂寞）
  const { spawn } = require('child_process');
  const ps = [];
  for (let k = 0; k < n; k++) {
    ps.push(new Promise((resolve, reject) => {
      const p = spawn('node', [tmpScript], { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '', err = '';
      p.stdout.on('data', (d) => (out += d));
      p.stderr.on('data', (d) => (err += d));
      p.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(`child exit ${code}: ${err.slice(0, 300)}`))));
    }));
  }
  return Promise.all(ps);
}

function loadVerify(dir) {
  const Module = require('module');
  const raw = require(RAW);
  raw.setRawDir(dir);
  return raw;
}

test('A) 控制组：无锁并发必须让链分叉（verifyEvolution 能红）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evo-unlocked-'));
  fs.mkdirSync(dir, { recursive: true });
  await runConcurrent(CHILD_UNLOCKED, dir);
  const raw = loadVerify(dir);
  const v = raw.verifyEvolution();
  const events = raw.readEvolution();
  const unique = new Set(events.map(e => e.hash)).size;
  // 判据：真并发 + 读写窗口已拉开，链必须分叉或哈希重复；两者都不满足 = 控制组失效
  assert.ok(
    v.valid === false || unique < events.length,
    `控制组意外全绿？valid=${v.valid} unique=${unique}/${events.length} —— 校验器可能假绿`
  );
});

test('B) 修复组：带锁并发 3×8=24 条，链完整、哈希全唯一', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evo-locked-'));
  fs.mkdirSync(dir, { recursive: true });
  await runConcurrent(CHILD_LOCKED, dir);
  const raw = loadVerify(dir);
  const events = raw.readEvolution();
  assert.equal(events.length, 24, `应有 24 条，实得 ${events.length}`);
  const unique = new Set(events.map(e => e.hash)).size;
  assert.equal(unique, 24, `哈希应全唯一，实得 ${unique}（分叉 = prev_hash 读旧）`);
  const v = raw.verifyEvolution();
  assert.equal(v.valid, true, `链应完整，实得 ${JSON.stringify(v)}`);
});
