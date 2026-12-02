#!/usr/bin/env node
/**
 * run-all-tests.js — CSB-Memory v1.1 全量测试运行器
 * 
 * 运行所有单元测试
 * 用法: node run-all-tests.js
 */

const { execSync } = require('child_process');
const path = require('path');

const tests = [
  { name: 'memory.js (core)', file: 'test-memory.js' },
  { name: 'access-writeback (2026-11-05)', file: 'test-access-writeback.js' },
  { name: 'lifecycle.js (core)', file: 'test-lifecycle.js' },
  { name: 'value-scorer.js (core)', file: 'test-value-scorer.js' },
  { name: 'hive.js (v1.0)', file: 'test-hive.js' },
  { name: 'propagation.js (v1.0)', file: 'test-propagation.js' },
  { name: 'raw.js (v1.1)', file: 'test-raw.js' },
  { name: 'sync-fidelity.js (2026-11-01 逐字保真)', file: 'test-sync-fidelity.js' },
  { name: 'evolution.js (P0-4)', file: 'test-evolution.js' },
  // [2026-11-29 接入] evolution-concurrent：上游 0d7d8b1 带了并发回归，
  //   但**没接进本运行器** —— 于是 `npm test` 根本不跑它（工具存在 ≠ 被调用）。
  //   该用例正是「控制组真并发必分叉 / 修复组 24/24 全唯一」的判据，不跑等于没修。
  { name: 'evolution-concurrent (2026-11-29 P0 并发回归)', file: 'evolution-concurrent.test.js' },
  { name: 'experience.js (Harness² C3)', file: 'test-experience.js' },
  { name: 'promotion-gate.js (P0-2)', file: 'test-promotion.js' },
  { name: 'type-infer.js (dream 断供修复)', file: 'test-type-infer.js' },
  { name: 'bid-signal.js (SPEC-MEM-0001)', file: 'bid-signal.test.js' },
  { name: 'bid-state.js (SPEC-MEM-0002)', file: 'bid-state.test.js' },
  { name: 'bid-connection.js (O6-S1)', file: 'bid-connection.test.js' },
  { name: 'bid-consent.js (O6-S3)', file: 'bid-consent.test.js' },
  { name: 'bid-fetch.js (O6-S4)', file: 'bid-fetch.test.js' },
  { name: 'bid-lexicon.js (RFC v2.2 P-11/P-12)', file: 'bid-lexicon.test.js' },
  { name: 'bid-p15.test.js (RFC v2.3 P-15 B)', file: 'bid-p15.test.js' },
  { name: 'skill-parity (技能包↔运行版单一真相)', file: 'test-skill-parity.js' },
  { name: 'atomic-identity (2026-11-28 P0 原子写/身份)', file: 'test-atomic-identity.js' },
  { name: 'no-hardcoded-identity (2026-11-28 P0 身份收口)', file: 'test-no-hardcoded-identity.js' },
  // [2026-11-29 补] 追加缓冲上限：写失败时 flush 保留缓冲重试，此前**无上限** → 内存泄漏
  { name: 'buffer-cap (2026-11-29 缓冲上限/失败口径)', file: 'test-buffer-cap.js' },
  { name: 'refine (2026-12-02 W1 提案→落盘→回滚)', file: 'refine.test.js' },
  { name: 'refine-review (2026-12-02 W2 异构评审闸门)', file: 'refine-review.test.js' },
  { name: 'skill-promote (2026-12-02 W4 经验→技能资产化)', file: 'skill-promote.test.js' },
  { name: 'refine-check (2026-12-02 W3 触发器状态机)', file: 'refine-check.test.js' },
  { name: 'relevance-summary (2026-12-02 W6 相关性摘要注入)', file: 'relevance-summary.test.js' },
  // [2026-12-02 CST-01] 一澜定：CSB 落盘时间一律 CST，禁止 UTC / 进程时区依赖
  { name: 'business-day (2026-12-02 业务日单点 + CST 时间戳)', file: 'test-business-day.js' },
  { name: 'cst-timezone (2026-12-02 CST 口径闸门 · 防回归)', file: 'test-cst-timezone.js' }
];

async function runAllTests() {
  console.log('=== CSB-Memory v1.1 全量测试 ===\n');
  
  let totalPassed = 0;
  let totalFailed = 0;
  let allPassed = true;
  const unparsed = [];
  
  for (const test of tests) {
    console.log(`运行测试: ${test.name}`);
    console.log('─'.repeat(50));
    
    try {
      const output = execSync(`node ${path.join(__dirname, test.file)}`, {
        encoding: 'utf-8',
        timeout: 30000
      });
      
      console.log(output);
      
      // 提取测试结果
      // [2026-11-29 修] 两种输出格式都要数：
      //   ① 本仓老格式「通过: N\n失败: M」（自写 assert 的文件）
      //   ② node:test 的「ℹ pass N / ℹ fail M」（bid-*.test.js、evolution-concurrent.test.js 等）
      //   原来只认 ① → ②那批文件**用例数一个都不计**，汇总写着「536 通过 · 100%」，
      //   实际跑的用例比这多。绿灯没错，**数字在说谎**。
      // [2026-12-02 修] 补第三种格式：新文件统一输出「结果: N passed, M failed」。
      //   此前只认 ①②，「结果:」那批（refine / refine-review / refine-check /
      //   skill-promote / relevance-summary，共 81 例）**一律计 0** —— 全绿但总数少报。
      //   与 11-29 那次的毛病同源：**绿灯没错，数字在说谎**。
      //   现在若三种格式都不匹配，显式记为 unparsed 并在汇总里点名，不再静默吞掉。
      // ① 老格式：可能是「通过: N\n失败: M」也可能是同一行「通过: N  失败: M」② node:test
      const match = output.match(/通过:\s*(\d+)[^\d\n]*\n?\s*失败:\s*(\d+)/);
      const resMatch = output.match(/结果: (\d+) passed, (\d+) failed/);
      if (match) {
        totalPassed += parseInt(match[1]);
        totalFailed += parseInt(match[2]);
      } else if (resMatch) {
        totalPassed += parseInt(resMatch[1]);
        totalFailed += parseInt(resMatch[2]);
      } else {
        // node:test 两种 reporter：spec（ℹ pass N）与 dot（# pass N）
        const p = output.match(/^(?:ℹ|#) pass (\d+)/m);
        const f = output.match(/^(?:ℹ|#) fail (\d+)/m);
        if (p) totalPassed += parseInt(p[1]);
        if (f) totalFailed += parseInt(f[1]);
        if (!p && !f) unparsed.push(test.file);
      }
    } catch (error) {
      console.log(`❌ 测试失败: ${error.message}`);
      allPassed = false;
      totalFailed++;
    }
    
    console.log('');
  }
  
  // 汇总结果
  console.log('═'.repeat(50));
  console.log('=== 汇总结果 ===');
  console.log(`总通过: ${totalPassed}`);
  console.log(`总失败: ${totalFailed}`);
  console.log(`总计: ${totalPassed + totalFailed}`);
  console.log(`通过率: ${((totalPassed / (totalPassed + totalFailed)) * 100).toFixed(1)}%`);
  if (unparsed.length) {
    console.log(`⚠️ 未识别用例数（这些文件跑了但数字没进汇总）: ${unparsed.join(', ')}`);
  }
  
  if (allPassed && totalFailed === 0) {
    console.log('\n✅ 所有测试通过！');
    process.exit(0);
  } else {
    console.log('\n❌ 存在测试失败！');
    process.exit(1);
  }
}

runAllTests().catch(console.error);
