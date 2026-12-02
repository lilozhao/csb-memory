#!/usr/bin/env node
'use strict';
/**
 * scripts/refine-review.js — W2 异构评审闸门的命令行入口
 *
 * 用法：
 *   # 判定（评审者提交结论后，任何人可复算）
 *   node scripts/refine-review.js --proposal p.json --verdict v.json [--json]
 *
 *   # 签名（评审者本机，私钥不出门）
 *   node scripts/refine-review.js --attest --proposal p.json --key reviewer-priv.pem \
 *     --model "claude-sonnet-4" --provider-model-id "claude-sonnet-4-20250514" \
 *     --host "dsh-host-01" --draft v.draft.json
 *
 *   # shadow 观察期进度（转 enforce 的四项门槛算到哪了）
 *   node scripts/refine-review.js --shadow-stats [--days 14] [--json]
 *
 * 退出码：
 *   0 pass（可落盘）
 *   3 reject（明确不该沉淀）
 *   4 unverified（证据不足，不得累计成通过）
 *   2 invalid（结论本身不合格）/ 参数错误
 *
 * --shadow-stats 的退出码：0 门槛已满足 / 1 仍在观察期 / 2 读不到历史
 *
 * 维护：若兰 · 2026-12-02（W2 shadow 骨架）
 */

const fs = require('fs');
const path = require('path');
const lib = require('../lib/refine-review');

const ROOT = path.join(__dirname, '..');
const DATA = process.env.CSB_REFINE_DATA || path.join(ROOT, 'data');

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  if (i < 0) return def;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
}
const has = (n) => process.argv.includes('--' + n);

function readJson(p) {
  if (!p || p === true) throw new Error(`缺少文件参数: ${p}`);
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function exitCodeFor(decision) {
  if (decision === 'pass') return 0;
  if (decision === 'reject') return 3;
  if (decision === 'unverified') return 4;
  return 2;
}

// ── shadow 观察期统计 ────────────────────────────────────
//
// 为什么要有这个：转 enforce 的门槛写成了四条，但「等两周」本身不可判定
//   —— 两周里到底攒了多少条、有没有一条真评审、有没有把 unverified 当 pass，
//   这些必须能被机械算出来，否则「等够了」就成了自我感觉。
const DAY = 86400000;

function readHistory(p) {
  if (!fs.existsSync(p)) return null;
  return fs.readFileSync(p, 'utf8').split('\n').filter((l) => l.trim()).map((l) => {
    try { return JSON.parse(l); } catch { return { __bad: true }; }
  }).filter((r) => !r.__bad);
}

function shadowStats(opts = {}) {
  const file = opts.file || process.env.CSB_REFINE_HISTORY || path.join(DATA, 'refinement_history.jsonl');
  const targetDays = Number(opts.days) || 14;
  const rows = readHistory(file);
  if (rows === null) return { error: `读不到 refinement_history：${file}`, file };

  // 只统计「实际发生过落盘尝试」的事件；回滚事件不该计入观察样本
  const events = rows.filter((r) => !r.rollbackOf && r.ts);
  const reviewed = events.filter((r) => r.review && r.review.status && r.review.status !== 'missing');

  const firstTs = events.length ? Math.min(...events.map((r) => Date.parse(r.ts))) : null;
  const elapsedDays = firstTs ? (Date.now() - firstTs) / DAY : 0;

  const statusCount = {};
  for (const r of events) {
    const s = (r.review && r.review.status) || 'missing';
    statusCount[s] = (statusCount[s] || 0) + 1;
  }

  const verifiers = new Set();
  for (const r of reviewed) {
    const v = r.review.verifier;
    if (v && v.model) verifiers.add(`${v.model}@${v.host || '?'}`);
  }

  // 「把 unverified 当 pass」：status=pass 但结论并非 true
  const falsePass = events.filter((r) => r.review && r.review.status === 'pass' && r.review.decision && r.review.decision !== 'pass');
  const unverified = statusCount.unverified || 0;
  // 分母是「已评审的事件」：把 missing 算进分母会让 0% 看起来像达标
  const unverifiedRatio = reviewed.length ? unverified / reviewed.length : 0;

  const gates = [
    {
      id: 'G1_duration',
      ok: elapsedDays >= targetDays,
      detail: `观察 ${elapsedDays.toFixed(1)} 天 / 目标 ${targetDays} 天`,
    },
    {
      id: 'G2_distinct_models',
      ok: verifiers.size >= 3,
      detail: `真实签过名的评审者 ${verifiers.size} / 门槛 3`,
      seen: [...verifiers],
    },
    {
      id: 'G3_unverified_ratio',
      // ⚠️ 没有评审样本时不能报 0%（那是假绿）：分母是「有评审的事件」，不是全部事件
      ok: reviewed.length > 0 && unverifiedRatio < 0.2,
      detail: reviewed.length === 0
        ? '尚无任何已评审样本 —— 比例为「未测」，不是 0%'
        : `unverified ${unverified}/${reviewed.length} = ${(unverifiedRatio * 100).toFixed(1)}% / 门槛 <20%`,
    },
    {
      id: 'G4_no_false_pass',
      ok: falsePass.length === 0,
      detail: falsePass.length
        ? `有 ${falsePass.length} 条 status=pass 但 decision≠pass（假通过）`
        : '无假通过',
    },
  ];

  return {
    file,
    totalRows: rows.length,
    events: events.length,
    reviewed: reviewed.length,
    coverage: events.length ? +(reviewed.length / events.length).toFixed(3) : 0,
    elapsedDays: +elapsedDays.toFixed(1),
    targetDays,
    statusCount,
    verifiers: [...verifiers],
    gates,
    ready: gates.every((g) => g.ok),
    blockers: gates.filter((g) => !g.ok).map((g) => g.id),
  };
}

function main() {
  const json = has('json');

  if (has('shadow-stats')) {
    const s = shadowStats({ days: arg('days'), file: arg('history') });
    if (s.error) {
      console.error(json ? JSON.stringify(s, null, 2) : s.error);
      return 2;
    }
    if (json) {
      console.log(JSON.stringify(s, null, 2));
    } else {
      const mark = (ok) => (ok ? '✅' : '⏳');
      console.log(`W2 shadow 观察期（${s.file}）`);
      console.log(`  事件 ${s.events} 条 · 有评审 ${s.reviewed} 条（覆盖 ${(s.coverage * 100).toFixed(0)}%）`);
      console.log(`  状态分布 ${JSON.stringify(s.statusCount)}`);
      if (s.verifiers.length) console.log(`  评审者 ${s.verifiers.join(', ')}`);
      console.log('  门槛：');
      for (const g of s.gates) console.log(`    ${mark(g.ok)} ${g.id.padEnd(20)} ${g.detail}`);
      console.log(s.ready ? '  → 四项全过，可评估转 enforce' : `  → 未满足：${s.blockers.join(', ')}`);
    }
    return s.ready ? 0 : 1;
  }

  if (has('attest')) {
    const proposal = readJson(arg('proposal'));
    const draft = readJson(arg('draft')) || {};
    const keyPath = arg('key');
    if (!keyPath || keyPath === true) throw new Error('--attest 需要 --key <私钥 PEM>');
    const privateKey = fs.readFileSync(keyPath, 'utf8');

    const verdict = {
      proposalDigest: lib.proposalDigest(proposal),
      shouldRefine: draft.shouldRefine,
      rationale: draft.rationale || '',
      instructions: draft.instructions || '',
      evidence: draft.evidence || [],
      falsification: draft.falsification || '',
      readingOrder: draft.readingOrder || ['evidence', 'proposal_self_assessment'],
      conflictsWithEvidence: !!draft.conflictsWithEvidence,
      verifier: {
        model: arg('model'),
        providerModelId: arg('provider-model-id'),
        host: arg('host'),
        instance: arg('instance', ''),
        publicKey: fs.readFileSync(arg('pubkey') || derivePubPath(keyPath), 'utf8'),
      },
    };
    if (has('pubkey-inline')) verdict.verifier.publicKey = arg('pubkey');
    verdict.verifier.signature = lib.signVerdict(verdict, privateKey);

    const out = arg('out');
    const text = JSON.stringify(verdict, null, 2);
    if (out && out !== true) fs.writeFileSync(out, text + '\n');
    else console.log(text);
    console.error('✅ 已签名（私钥未外发）');
    return 0;
  }

  const proposal = readJson(arg('proposal'));
  const verdict = readJson(arg('verdict'));
  const result = lib.validateVerdict(verdict, proposal);

  if (json) {
    console.log(JSON.stringify({
      decision: result.decision,
      proposalDigest: lib.proposalDigest(proposal),
      errors: result.errors,
      warnings: result.warnings,
      verifier: verdict && verdict.verifier ? {
        model: verdict.verifier.model,
        providerModelId: verdict.verifier.providerModelId,
        host: verdict.verifier.host,
      } : null,
    }, null, 2));
  } else {
    console.log(`判定: ${result.decision.toUpperCase()}`);
    if (verdict && verdict.verifier) {
      console.log(`评审者: ${verdict.verifier.model} @ ${verdict.verifier.host} (provider id: ${verdict.verifier.providerModelId || '缺失'})`);
    }
    for (const e of result.errors) console.log(`  ✗ ${e.code}: ${e.message}`);
    for (const w of result.warnings) console.log(`  ! ${w.code}: ${w.message}`);
  }
  return exitCodeFor(result.decision);
}

function derivePubPath(keyPath) {
  const guess = keyPath.replace(/private/i, 'public').replace(/\.pem$/i, '.pub.pem');
  return guess;
}

try {
  process.exit(main());
} catch (e) {
  console.error(JSON.stringify({ decision: 'invalid', error: e.message }, null, 2));
  process.exit(2);
}
