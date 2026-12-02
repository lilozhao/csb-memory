#!/usr/bin/env node
'use strict';
/**
 * scripts/skill-promote.js — W4 经验 → 技能资产化流水线
 *
 * EXPERIENCE(skill) → candidate → 测试绿 → 变异红 → refine 事件 → 落 SKILLS_ROOT
 *
 * 用法：
 *   node scripts/skill-promote.js --dir <候选目录> [--dry-run] [--json]
 *   node scripts/skill-promote.js --dir <候选目录> --apply      # 走 W1，可回滚
 *   node scripts/skill-promote.js --list [--json]
 *
 * 候选目录约定：
 *   card.json   skill-card（见 lib/skill-card.js）
 *   SKILL.md    技能说明
 *   lib/…       实现
 *   test/…      测试（必须能红）
 *
 * 退出码：0 成功 / 1 门槛未过 / 2 参数或内部错误
 *
 * 环境：
 *   CSB_SKILLS_ROOT   技能根目录（默认 ~/.openclaw/skills）
 *   CSB_REFINE_*      透传给 refine.js（history / undo / 经验目录）
 *
 * 维护：若兰 · 2026-12-02（W4）
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const cardLib = require('../lib/skill-card');

const ROOT = path.join(__dirname, '..');
const REFINE = path.join(ROOT, 'scripts', 'refine.js');
const SKILLS_ROOT = process.env.CSB_SKILLS_ROOT || path.join(os.homedir(), '.openclaw', 'skills');

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  if (i < 0) return def;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
}
const has = (n) => process.argv.includes('--' + n);

function listPromoted(json) {
  const rows = [];
  if (fs.existsSync(SKILLS_ROOT)) {
    for (const d of fs.readdirSync(SKILLS_ROOT)) {
      const marker = path.join(SKILLS_ROOT, d, '.csb-refine.json');
      if (!fs.existsSync(marker)) continue;
      try {
        const m = JSON.parse(fs.readFileSync(marker, 'utf8'));
        rows.push({ name: m.id || d, promotedAt: m.promotedAt, provenance: m.provenance, expiry: m.expiry });
      } catch { rows.push({ name: d, error: 'marker unreadable' }); }
    }
  }
  if (json) console.log(JSON.stringify(rows, null, 2));
  else if (!rows.length) console.log('（尚无 refine 晋升的技能）');
  else for (const r of rows) console.log(`${r.promotedAt || '?'}  ${r.name}  ← ${(r.provenance || []).join(', ')}`);
  return rows;
}

function main() {
  if (has('list')) { listPromoted(has('json')); return 0; }

  const dir = arg('dir');
  if (!dir || dir === true) { console.error('缺少 --dir <候选目录>'); return 2; }
  const abs = path.resolve(dir);
  const cardPath = path.join(abs, 'card.json');
  if (!fs.existsSync(cardPath)) { console.error(`找不到 ${cardPath}`); return 2; }

  let card;
  try { card = JSON.parse(fs.readFileSync(cardPath, 'utf8')); }
  catch (e) { console.error(`card.json 解析失败：${e.message}`); return 2; }

  console.log(`候选: ${card.name}  (dir=${abs})`);
  const prep = cardLib.preparePromotion(card, abs, { scope: arg('scope', 'local') });

  if (prep.green) {
    console.log(`  测试绿: exit ${prep.green.status}  ${cardLib_note(prep.green)}`);
  }
  if (prep.mutation) {
    console.log(`  变异红: ${prep.mutation.ok ? 'exit ' + prep.mutation.status + '（测试确实会失败，好）' : prep.mutation.reason}`);
  }
  if (!prep.ok) {
    console.error('❌ 门槛未过，不晋升：');
    for (const e of prep.errors) console.error(`   ${e.code}: ${e.message}`);
    return 1;
  }

  if (has('dry-run') || !has('apply')) {
    console.log('✅ 门槛全过（未落盘）。加 --apply 走 W1 refine 落盘。');
    if (has('json')) console.log(JSON.stringify(prep.event, null, 2));
    return 0;
  }

  const tmp = path.join(os.tmpdir(), `csb-skill-${Date.now()}.json`);
  fs.writeFileSync(tmp, JSON.stringify(prep.event, null, 2));
  const r = spawnSync(process.execPath, [REFINE, '--apply', '--input', tmp], {
    encoding: 'utf8',
    env: { ...process.env, CSB_SKILLS_ROOT: SKILLS_ROOT },
  });
  try { fs.unlinkSync(tmp); } catch { /* noop */ }

  if (r.status !== 0) {
    console.error('❌ refine 落盘失败：');
    console.error((r.stderr || r.stdout || '').trim());
    return r.status === 1 ? 1 : 2;
  }
  let out = {};
  try { out = JSON.parse(r.stdout); } catch { /* 保留原样 */ }
  console.log(`✅ 已晋升: ${card.name} → ${path.join(SKILLS_ROOT, card.name)}`);
  if (out.id) console.log(`   refine 事件: ${out.id}（可用 node scripts/refine.js --rollback ${out.id} 回滚）`);
  if (out.review) console.log(`   评审: mode=${out.review.mode} status=${out.review.status}`);
  return 0;
}

function cardLib_note(g) {
  const line = ((g.stdout || '').trim().split('\n').pop() || '').slice(0, 80);
  return line ? `· ${line}` : '';
}

try { process.exit(main()); }
catch (e) { console.error(`内部错误: ${e.message}`); process.exit(2); }
