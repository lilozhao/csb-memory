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
  { name: 'buffer-cap (2026-11-29 缓冲上限/失败口径)', file: 'test-buffer-cap.js' }
];

async function runAllTests() {
  console.log('=== CSB-Memory v1.1 全量测试 ===\n');
  
  let totalPassed = 0;
  let totalFailed = 0;
  let allPassed = true;
  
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
      const match = output.match(/通过: (\d+)\n失败: (\d+)/);
      if (match) {
        totalPassed += parseInt(match[1]);
        totalFailed += parseInt(match[2]);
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
  
  if (allPassed && totalFailed === 0) {
    console.log('\n✅ 所有测试通过！');
    process.exit(0);
  } else {
    console.log('\n❌ 存在测试失败！');
    process.exit(1);
  }
}

runAllTests().catch(console.error);
