'use strict';
/**
 * lib/skill-card.js — W4 经验 → 技能资产化：skill-card 校验 + 可执行验证
 *
 * 契约来源：from-zhiwei/CSB-OPTIMIZATION-PRIME-AGENT-2026-12-02.md W4
 * 三条门槛（沿用 memory P0-2）：
 *   ① 无 verification_evidence 不晋升
 *   ② 无测试，或测试不能红 → 不晋升
 *   ③ 晋升事件本身记一条 W1 refine 事件，可回滚
 *
 * 核心设计：**测试必须能红**。
 *   先把实现换成 stub（mutant），再跑同一个测试；仍然全绿 = 测试没在测实现。
 *   这是唯一能机械证明「测试有意义」的办法，比看测试文件内容可靠。
 *
 * [2026-12-02 若兰]
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const MAX_FILE_BYTES = 64 * 1024;
const TEST_TIMEOUT_MS = 60 * 1000;

const MUTANT = {
  node: "throw new Error('csb-mutant: implementation replaced');\n",
  python: "raise RuntimeError('csb-mutant: implementation replaced')\n",
  shell: "#!/bin/sh\nexit 1\n",
};

function str(v) { return typeof v === 'string' ? v.trim() : ''; }

function validateCard(card) {
  const errors = [];
  if (!card || typeof card !== 'object') return [{ code: 'E_BAD_CARD', message: 'card 必须是 JSON 对象' }];
  if (!NAME_RE.test(str(card.name))) errors.push({ code: 'E_BAD_NAME', message: 'name 必须是 1-64 位小写字母/数字/._-' });
  if (!str(card.description)) errors.push({ code: 'E_NO_DESCRIPTION', message: 'description 必填' });
  if (str(card.description).length < 10) errors.push({ code: 'E_SHORT_DESCRIPTION', message: 'description 太短（<10 字），下游无法判断何时该用' });

  const ref = card.reference || {};
  if (!['python', 'node', 'shell'].includes(ref.type)) {
    errors.push({ code: 'E_BAD_REFERENCE_TYPE', message: 'reference.type 必须是 python | node | shell' });
  }
  if (!str(ref.import) && ref.type !== 'shell') errors.push({ code: 'E_NO_IMPORT', message: 'reference.import 必填' });
  if (!str(ref.callable)) errors.push({ code: 'E_NO_CALLABLE', message: 'reference.callable 必填' });

  const prov = Array.isArray(card.provenance) ? card.provenance : [];
  if (prov.length === 0) errors.push({ code: 'E_NO_PROVENANCE', message: 'provenance 必填' });
  if (!prov.some((p) => typeof p === 'string' && /^exp:[\w.-]+$/.test(p))) {
    errors.push({ code: 'E_NO_EXPERIENCE_SOURCE', message: 'provenance 必须含 exp:<id>（C6 只从经验晋升）' });
  }
  if (!card.expiry) errors.push({ code: 'E_NO_EXPIRY', message: 'expiry 必填（ISO 日期或 never）' });
  if (!card.side_effects) errors.push({ code: 'E_NO_SIDE_EFFECTS', message: 'side_effects 必填（none 也要写）' });

  const test = card.test || {};
  if (!str(test.command)) errors.push({ code: 'E_NO_TEST', message: 'test.command 必填（无测试不晋升）' });

  const impl = card.implementation || {};
  if (!str(impl.path)) errors.push({ code: 'E_NO_IMPLEMENTATION', message: 'implementation.path 必填（变异测试需要替换它）' });
  if (!MUTANT[ref.type]) errors.push({ code: 'E_NO_MUTANT', message: `没有 ${ref.type} 的 mutant 模板` });

  const files = Array.isArray(card.files) ? card.files : [];
  if (files.length === 0) errors.push({ code: 'E_NO_FILES', message: 'files 不能为空' });
  if (!files.includes('SKILL.md')) errors.push({ code: 'E_NO_SKILL_MD', message: 'files 必须包含 SKILL.md' });
  if (impl.path && !files.includes(impl.path)) {
    errors.push({ code: 'E_IMPL_NOT_LISTED', message: `implementation.path (${impl.path}) 必须在 files 里` });
  }
  return errors;
}

function safeJoin(root, rel) {
  const norm = path.normalize(rel);
  if (path.isAbsolute(rel) || norm.startsWith('..') || norm.includes('..' + path.sep)) {
    throw new Error(`非法路径：${rel}`);
  }
  const full = path.join(root, norm);
  if (!full.startsWith(path.resolve(root))) throw new Error(`越界路径：${rel}`);
  return full;
}

function run(cwd, command) {
  const r = spawnSync(command, {
    cwd,
    shell: true,
    encoding: 'utf8',
    timeout: TEST_TIMEOUT_MS,
    env: { ...process.env, CSB_SKILL_TEST: '1' },
  });
  return {
    status: r.status === null ? -1 : r.status,
    stdout: (r.stdout || '').slice(-2000),
    stderr: (r.stderr || '').slice(-2000),
    timedOut: r.error && r.error.code === 'ETIMEDOUT',
  };
}

/** 测试必须绿 */
function verifyGreen(dir, command) {
  const r = run(dir, command);
  return { ok: r.status === 0, ...r };
}

/**
 * 测试必须能红：把实现替换成 mutant，跑同一个测试，期望非 0。
 * 无论结果如何都恢复原文件。
 */
function verifyMutationRed(dir, card) {
  const implPath = safeJoin(dir, card.implementation.path);
  if (!fs.existsSync(implPath)) {
    return { ok: false, reason: `implementation 不存在：${card.implementation.path}` };
  }
  const original = fs.readFileSync(implPath);
  const stub = MUTANT[card.reference.type];
  if (!stub) return { ok: false, reason: `没有 ${card.reference.type} 的 mutant 模板` };

  let r;
  try {
    fs.writeFileSync(implPath, stub);
    r = run(dir, card.test.command);
  } finally {
    fs.writeFileSync(implPath, original);
  }
  if (r.timedOut) return { ok: false, reason: 'mutant 下测试超时（不算能红，属未测）', ...r };
  if (r.status === 0) {
    return { ok: false, reason: '变异测试仍全绿：测试没有真正检验实现', ...r };
  }
  return { ok: true, ...r };
}

function collectFiles(dir, card) {
  const out = [];
  for (const rel of card.files) {
    const full = safeJoin(dir, rel);
    if (!fs.existsSync(full)) throw new Error(`文件缺失：${rel}`);
    const content = fs.readFileSync(full, 'utf8');
    if (Buffer.byteLength(content, 'utf8') > MAX_FILE_BYTES) throw new Error(`文件过大（>64KB）：${rel}`);
    out.push({ path: rel, content });
  }
  return out;
}

function digestCard(card) {
  const keys = Object.keys(card).sort();
  const norm = {};
  for (const k of keys) norm[k] = card[k];
  return crypto.createHash('sha256').update(JSON.stringify(norm)).digest('hex');
}

/**
 * 跑完整门槛并生成 W1 refine 事件（不落盘）
 * @returns {{ok:boolean, errors:Array, event?:object, green?:object, mutation?:object}}
 */
function preparePromotion(card, dir, opts = {}) {
  const errors = validateCard(card);
  if (errors.length) return { ok: false, errors };

  for (const rel of card.files) {
    try { safeJoin(dir, rel); } catch (e) { return { ok: false, errors: [{ code: 'E_UNSAFE_PATH', message: e.message }] }; }
    if (!fs.existsSync(safeJoin(dir, rel))) {
      return { ok: false, errors: [{ code: 'E_FILE_MISSING', message: `文件缺失：${rel}` }] };
    }
  }

  const green = verifyGreen(dir, card.test.command);
  if (!green.ok) {
    return {
      ok: false,
      green,
      errors: [{
        code: 'E_TEST_NOT_GREEN',
        message: `测试未通过（exit ${green.status}）：${(green.stderr || green.stdout || '').trim().slice(0, 300)}`,
      }],
    };
  }

  const mutation = verifyMutationRed(dir, card);
  if (!mutation.ok) {
    return { ok: false, green, mutation, errors: [{ code: 'E_TEST_ALWAYS_GREEN', message: mutation.reason }] };
  }

  let files;
  try { files = collectFiles(dir, card); }
  catch (e) { return { ok: false, errors: [{ code: 'E_FILE_READ', message: e.message }] }; }

  const evidence = opts.evidence ||
    `${card.test.command} → exit 0；mutant 替换 ${card.implementation.path} 后同一命令 → exit ${mutation.status}（证明测试会红）`;

  const event = {
    trigger: 'manual',
    scope: opts.scope || 'local',
    summary: `C6 晋升：经验 → 技能 ${card.name}`,
    rationale: `来源经验 ${card.provenance.join(', ')}；测试绿且变异红，两证齐`,
    evidence: [...card.provenance, `cmd:${card.test.command}`, `card:${digestCard(card).slice(0, 16)}`],
    expectedOutcome: `技能 ${card.name} 可被 ${card.reference.type} 调用；失效时删目录即可回滚`,
    edits: [{
      action: 'create',
      kind: 'skill',
      id: card.name,
      provenance: card.provenance,
      expiry: card.expiry,
      side_effects: card.side_effects,
      files,
      verification: {
        command: card.test.command,
        evidence,
        mutation: { command: card.test.command, mutant_of: card.implementation.path, exit: mutation.status },
      },
    }],
    anchor: opts.anchor || { kind: 'none' },
  };

  return { ok: true, errors: [], event, green, mutation, cardDigest: digestCard(card) };
}

module.exports = {
  MUTANT,
  MAX_FILE_BYTES,
  validateCard,
  verifyGreen,
  verifyMutationRed,
  safeJoin,
  collectFiles,
  digestCard,
  preparePromotion,
};
