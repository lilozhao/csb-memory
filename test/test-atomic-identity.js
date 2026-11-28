#!/usr/bin/env node
/**
 * test-atomic-identity.js — 原子写 / 文件锁 / 身份单一源
 *
 * 对应 2026-11-28 P0：
 *   - memory 主路径崩溃不截断
 *   - 多进程写不丢条目
 *   - 身份从 env/identity.json 取，取不到写 unknown，不猜具体 Agent
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { atomicWriteFileSync, withFileLock, appendLineSync } = require('../lib/core/atomic');
const { resolveAgentName } = require('../lib/core/agent-identity');

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log('  ✅ ' + name); }
  else { fail++; console.log('  ❌ ' + name, extra === undefined ? '' : extra); }
};
const tmpdir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'csb-atomic-'));

// ── 身份解析 ─────────────────────────────────────────────
{
  ok('CSB_MEMORY_AGENT 优先', resolveAgentName({ env: { CSB_MEMORY_AGENT: '测试员' } }) === '测试员');
  ok('A2A_AGENT_NAME 回退', resolveAgentName({ env: { A2A_AGENT_NAME: '阿轩' } }) === '阿轩');
  ok('CDP_NAME 历史兼容', resolveAgentName({ env: { CDP_NAME: '明德' } }) === '明德');

  const dir = tmpdir();
  const idFile = path.join(dir, 'identity.json');
  fs.writeFileSync(idFile, JSON.stringify({ name: '舟楫' }));
  ok('identity.json 回退', resolveAgentName({ env: { CSB_IDENTITY_PATH: idFile } }) === '舟楫');

  // [2026-11-28 修假红] 这两条必须与**本机环境解耦**。
  //   原写法 `resolveAgentName({ env: {} })` 假设「env 空 = 无来源」，但解析器第 5 条会
  //   去探兄弟路径的 identity.json —— 本机 workspace/identity.json 存在（name=若兰），
  //   于是「无来源」这个前提永远不成立，测试恒红。假红和假绿一样贵：
  //   红得没道理，真红就没人看了。
  //   隔离法：用 CSB_IDENTITY_PATH 显式指向不存在的文件 → 只探这一个 → 真的无来源。
  const NO_SRC = { CSB_IDENTITY_PATH: path.join(dir, 'no-such-identity.json') };
  ok('无来源 → unknown（不猜）', resolveAgentName({ env: NO_SRC }) === 'unknown');
  let threw = false;
  try { resolveAgentName({ env: NO_SRC, required: true }); } catch { threw = true; }
  ok('required=true 无来源 → 抛错', threw);
  fs.rmSync(dir, { recursive: true, force: true });
}

// ── 原子写 ───────────────────────────────────────────────
{
  const dir = tmpdir();
  const file = path.join(dir, 'memory.md');
  atomicWriteFileSync(file, '第一版');
  ok('原子写内容正确', fs.readFileSync(file, 'utf8') === '第一版');
  atomicWriteFileSync(file, '第二版');
  ok('原子写覆盖正确', fs.readFileSync(file, 'utf8') === '第二版');
  const leftovers = fs.readdirSync(dir).filter((f) => f.includes('.tmp-'));
  ok('原子写无 tmp 残留', leftovers.length === 0, leftovers.join(','));

  appendLineSync(file, 'third');
  appendLineSync(file, 'fourth');
  ok('appendLineSync 追加两行', fs.readFileSync(file, 'utf8').endsWith('third\nfourth\n'));

  const lockFile = `${file}.lock`;
  const locked = withFileLock(file, () => {
    ok('锁内可见 lock 文件', fs.existsSync(lockFile));
    return 42;
  });
  ok('withFileLock 返回 fn 的返回值', locked === 42);
  ok('锁释放后 lock 文件消失', !fs.existsSync(lockFile));
  fs.rmSync(dir, { recursive: true, force: true });
}

// ── 多进程并发：2 个进程各 +10，最终必须 20（慢盘上 fsync 很贵，别把 CI 拖死）──
(async () => {
  const dir = tmpdir();
  const counter = path.join(dir, 'counter.txt');
  const atomicPath = path.join(__dirname, '..', 'lib', 'core', 'atomic.js');
  const code = `
    const fs = require('fs');
    const { withFileLock, atomicWriteFileSync } = require(${JSON.stringify(atomicPath)});
    for (let i = 0; i < 10; i++) {
      withFileLock(process.env.COUNTER, () => {
        const n = fs.existsSync(process.env.COUNTER) ? parseInt(fs.readFileSync(process.env.COUNTER, 'utf8'), 10) || 0 : 0;
        atomicWriteFileSync(process.env.COUNTER, String(n + 1));
      });
    }
  `;
  const runs = Array.from({ length: 2 }, () => new Promise((resolve) => {
    const child = spawn(process.execPath, ['-e', code], { env: { ...process.env, COUNTER: counter } });
    let err = '';
    child.stderr.on('data', (d) => { err += d; });
    child.on('exit', (codeNum) => {
      if (codeNum !== 0) console.log('  [child stderr] ' + err.split('\n')[0]);
      resolve(codeNum);
    });
  }));
  const codes = await Promise.all(runs);
  const value = parseInt(fs.readFileSync(counter, 'utf8'), 10);
  ok('2 进程并发写不丢条（20）', value === 20 && codes.every((c) => c === 0), `value=${value} codes=${codes}`);
  fs.rmSync(dir, { recursive: true, force: true });

  console.log(`\n通过: ${pass}\n失败: ${fail}`);
  process.exit(fail ? 1 : 0);
})();
