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
 * 退出码：
 *   0 pass（可落盘）
 *   3 reject（明确不该沉淀）
 *   4 unverified（证据不足，不得累计成通过）
 *   2 invalid（结论本身不合格）/ 参数错误
 *
 * 维护：若兰 · 2026-12-02（W2 shadow 骨架）
 */

const fs = require('fs');
const path = require('path');
const lib = require('../lib/refine-review');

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

function main() {
  const json = has('json');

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
