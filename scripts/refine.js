#!/usr/bin/env node
/**
 * refine.mjs — CSB-REFINE 回路（W1）
 *
 * 提案来源：from-zhiwei/CSB-OPTIMIZATION-PRIME-AGENT-2026-12-02.md（Dsh-澈，2026-12-02）
 * 设计冻结：docs/csb-refine-w1-schema-freeze.md（若兰，2026-12-02）
 *
 * 一句话：模型只能「提改稿」，不能「直接改」。
 *   提案 JSON → 7 条 fail-closed 校验 → 确定性落盘 → 可回滚
 *
 * 复用（不重造）：
 *   - lib/core/atomic.js  atomicWriteFileSync / withFileLock / appendLineSync
 *   - lib/raw/raw.js      appendEvolution / verifyEvolution（哈希链）
 *   - lib/experience.js   validateEntry（EXPERIENCE 四硬字段）
 *
 * 用法：
 *   node refine.mjs --dry-run  --input <file.json|->   # 只校验，输出 verdict
 *   node refine.mjs --apply    --input <file.json|->   # 原子写 + 追加 history
 *   node refine.mjs --rollback <refine_id>             # 反演 before/after
 *   node refine.mjs --list [--json] [--since 7d]
 *
 * 退出码：0 成功 / 1 校验拒绝 / 2 内部错误
 *
 * [2026-12-02 若兰] v1 落点仅 memory + experience 两种 kind。
 *   lesson/correction/skill/prompt 明确返回 E_UNSUPPORTED_KIND（fail-closed），
 *   不做「假装支持」——W4 再补 skill adapter。
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const { atomicWriteFileSync, withFileLock, appendLineSync } = require('../lib/core/atomic');
const raw = require('../lib/raw/raw');
const exp = require('../lib/experience');
const reviewLib = require('../lib/refine-review');

const REPO = path.join(__dirname, '..');
const DATA = path.join(REPO, 'data');

const HISTORY = process.env.CSB_REFINE_HISTORY || path.join(DATA, 'refinement_history.jsonl');
const UNDO_DIR = process.env.CSB_REFINE_UNDO || path.join(DATA, 'refinement_undo');
const MEMORY_DIR = process.env.CSB_MEMORY_DIR || path.join(DATA, 'a2a-memories');
const EXPERIENCE_DIR = process.env.CSB_REFINE_EXPERIENCE_DIR || path.join(DATA, 'experience');
const RAW_DIR = process.env.CSB_REFINE_RAW_DIR || path.join(DATA, 'raw');
// SKILLS_ROOT 参数化（D5）：默认 OpenClaw 技能目录；换宿主改成 env 即可
const SKILLS_ROOT = process.env.CSB_SKILLS_ROOT || path.join(os.homedir(), '.openclaw', 'skills');
const MAX_SKILL_FILE_BYTES = 64 * 1024;

raw.setRawDir(RAW_DIR);

const SUPPORTED_KINDS = ['memory', 'experience', 'skill'];
const ACTIONS = ['create', 'update', 'deprecate'];
const SCOPES = ['local', 'project', 'community'];
const TRIGGERS = ['turn_end', 'checkpoint', 'manual'];
const MAX_EDITS = 20;
const MAX_CONTENT_BYTES = 8 * 1024;
const UNDO_RETENTION_DAYS = 30;
const PROTECTED_MARKERS = ['CSB:PROTECTED', 'charter:C2', 'base identity'];

const EXIT_OK = 0;
const EXIT_REJECT = 1;
const EXIT_ERROR = 2;

// ── 基础工具 ─────────────────────────────────────────────

function sha256(s) {
  return crypto.createHash('sha256').update(String(s)).digest('hex');
}
function nowIso() { return require('../lib/core/business-day').cstNow(); }   // CST-01
function refId() {
  const t = nowIso().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  return `refine_${t}_${crypto.randomBytes(2).toString('hex')}`;
}
function fail(code, message, extra = {}) {
  return { code, message, ...extra };
}
function readJsonInput(p) {
  const text = !p || p === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(p, 'utf8');
  return JSON.parse(text);
}


/** 把契约里的 expiry（"never" | ISO 日期）归一成 EXPERIENCE 的对象形态 */
function normalizeExpiry(v) {
  if (v && typeof v === 'object') return v;
  if (v === 'never') return { kind: 'never' };
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)) return { kind: 'date', at: v };
  return v;
}
/** 把 side_effects（"none" | 字符串 | 数组）归一成数组 */
function normalizeSideEffects(v) {
  if (Array.isArray(v)) return v;
  if (v === undefined || v === null) return v;
  if (v === 'none' || v === '') return [];
  return [String(v)];
}

// ── memory 存储适配器（frontmatter 块） ─────────────────

function memoryFile(agent) {
  if (!agent || !/^[\w\u4e00-\u9fa5.-]{1,64}$/.test(agent)) {
    throw new Error('memory 编辑必须提供合法 agent 名');
  }
  return path.join(MEMORY_DIR, `${agent}.md`);
}

/** 按「行首 ---」切块；首块可能是文件头 */
function splitMemoryChunks(text) {
  const chunks = text.split(/\n\n(?=---\r?\n)/);
  return chunks.map((chunk, i) => {
    const m = chunk.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n\r?\n?([\s\S]*)$/);
    if (!m) return { index: i, isBlock: false, text: chunk };
    const idm = m[1].match(/^id:\s*"?([^"\n]+)"?\s*$/m);
    return {
      index: i,
      isBlock: !!idm,
      text: chunk,
      id: idm ? idm[1] : null,
      front: m[1],
      content: m[2],
    };
  });
}

function findMemoryBlock(chunks, id) {
  return chunks.find((c) => c.isBlock && c.id === id) || null;
}

function rebuildBlock(block, { content, frontPatch = {} } = {}) {
  let front = block.front;
  for (const [k, v] of Object.entries(frontPatch)) {
    const line = `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`;
    const re = new RegExp(`^${k}:.*$`, 'm');
    front = re.test(front) ? front.replace(re, line) : `${front}\n${line}`;
  }
  return `---\n${front}\n---\n\n${content}`;
}

// ── experience 存储适配器（按月 JSONL） ─────────────────

function experienceFiles() {
  if (!fs.existsSync(EXPERIENCE_DIR)) return [];
  return fs.readdirSync(EXPERIENCE_DIR)
    .filter((f) => /^\d{4}-\d{2}\.jsonl$/.test(f))
    .sort()
    .map((f) => path.join(EXPERIENCE_DIR, f));
}

function findExperience(id) {
  for (const file of experienceFiles()) {
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].trim()) continue;
      let rec;
      try { rec = JSON.parse(lines[i]); } catch { continue; }
      if (rec.id === id) return { file, lineIndex: i, record: rec, text: JSON.stringify(rec) };
    }
  }
  return null;
}

function experienceHash(record) {
  const { hash, ...body } = record; // eslint-disable-line no-unused-vars
  return sha256(JSON.stringify(body));
}

// ── 校验 ────────────────────────────────────────────────

function hasEvidenceAnchor(evidence) {
  if (!Array.isArray(evidence)) return false;
  return evidence.some((e) => typeof e === 'string' && (
    /^raw:[\w.-]+$/.test(e) ||
    /^file:.+:\d+$/.test(e) ||
    /^cmd:.+$/.test(e) ||
    /^git:[0-9a-f]{7,40}$/i.test(e) ||
    /^forum:.+$/.test(e)
  ));
}

function isProtectedEdit(edit) {
  const blob = `${edit.id || ''}\n${edit.title || ''}\n${edit.content || ''}`;
  if (PROTECTED_MARKERS.some((m) => blob.includes(m))) return true;
  if (typeof edit.id === 'string' && /^base[._]/i.test(edit.id)) return true;
  if (edit.kind === 'memory' && /^base[._]/i.test(edit.id || '')) return true;
  return false;
}

/**
 * 校验事件（含目标解析）。返回 { errors, plan }
 * plan = 已解析的目标与 before 快照，供 apply 在锁内复核
 */
function validateEvent(ev, { forApply = false } = {}) {
  const errors = [];

  if (!ev || typeof ev !== 'object') {
    return { errors: [fail('E_BAD_EVENT', '事件必须是 JSON 对象')], plan: null };
  }
  if (!TRIGGERS.includes(ev.trigger)) errors.push(fail('E_BAD_TRIGGER', `trigger 必须是 ${TRIGGERS.join('|')}`));
  if (!SCOPES.includes(ev.scope)) errors.push(fail('E_BAD_SCOPE', `scope 必须是 ${SCOPES.join('|')}`));
  if (!ev.summary || typeof ev.summary !== 'string') errors.push(fail('E_NO_SUMMARY', 'summary 必填'));
  if (!ev.expectedOutcome || typeof ev.expectedOutcome !== 'string') {
    errors.push(fail('E_NO_EXPECTED_OUTCOME', 'expectedOutcome 必填（可证伪的验证方式）'));
  }
  if (!hasEvidenceAnchor(ev.evidence)) {
    errors.push(fail('E_NO_EVIDENCE', 'evidence 必须至少含一个可解析锚（raw:<id> / file:<path>:<line> / cmd:<...> / git:<sha> / forum:<id>）'));
  }

  if (ev.scope === 'community') {
    const l3 = ev.l3;
    if (!l3 || !l3.signer || !l3.at || !l3.digest) {
      errors.push(fail('E_NO_L3', 'scope=community 必须带 l3 {signer, at, digest}'));
    } else {
      const proposer = ev.proposedBy || process.env.CSB_REFINE_PROPOSER || null;
      const developer = ev.developer || process.env.CSB_REFINE_DEVELOPER || null;
      if (!proposer || !developer) {
        errors.push(fail('E_NO_L3', '未声明 proposedBy/developer，无法证明 L3 非自签（禁止默认值）'));
      } else if (l3.signer === proposer || l3.signer === developer) {
        errors.push(fail('E_L3_SELF_SIGNED', `L3 签名者 ${l3.signer} 不能是提案方或开发方`));
      }
    }
  }

  const edits = Array.isArray(ev.edits) ? ev.edits : [];
  if (edits.length === 0) errors.push(fail('E_NO_EDITS', 'edits 不能为空'));
  if (edits.length > MAX_EDITS) errors.push(fail('E_TOO_MANY_EDITS', `单次 edits 不得超过 ${MAX_EDITS} 条`));

  const plan = { memoryWrites: [], experienceWrites: [], skillWrites: [] };
  const seen = new Set();

  for (let i = 0; i < edits.length; i++) {
    const edit = edits[i];
    const at = `edits[${i}]`;

    if (!edit || typeof edit !== 'object') {
      errors.push(fail('E_BAD_EDIT', `${at} 必须是对象`));
      continue;
    }
    if (!ACTIONS.includes(edit.action)) errors.push(fail('E_BAD_ACTION', `${at}.action 必须是 ${ACTIONS.join('|')}`));
    if (!SUPPORTED_KINDS.includes(edit.kind)) {
      errors.push(fail('E_UNSUPPORTED_KIND', `${at}.kind=${edit.kind} 在 v1 未接线（支持: ${SUPPORTED_KINDS.join('|')}）`));
      continue;
    }
    if (isProtectedEdit(edit)) {
      errors.push(fail('E_PROTECTED_TARGET', `${at} 命中受保护段（base identity / charter C2），整体拒绝`));
      continue;
    }
    if (edit.content && Buffer.byteLength(edit.content, 'utf8') > MAX_CONTENT_BYTES) {
      errors.push(fail('E_TOO_LONG', `${at}.content 超过 ${MAX_CONTENT_BYTES} 字节`));
    }

    const key = `${edit.kind}:${edit.agent || ''}:${edit.id || ''}:${edit.action}`;
    if (seen.has(key)) errors.push(fail('E_DUPLICATE_EDIT', `${at} 与本次事件内其他 edit 重复`));
    seen.add(key);

    if (edit.kind === 'memory') {
      if (!edit.agent) { errors.push(fail('E_NO_AGENT', `${at}.agent 必填（memory 落点按 agent 分文件）`)); continue; }
      const file = memoryFile(edit.agent);
      const exists = fs.existsSync(file);
      const text = exists ? fs.readFileSync(file, 'utf8') : '';
      const chunks = exists ? splitMemoryChunks(text) : [];
      const block = edit.id ? findMemoryBlock(chunks, edit.id) : null;

      if (edit.action === 'create') {
        if (!edit.id) { errors.push(fail('E_NO_ID', `${at}.id 必填`)); continue; }
        if (!edit.title || !edit.content) { errors.push(fail('E_MISSING_FIELDS', `${at} create 需要 title + content`)); continue; }
        if (block) errors.push(fail('E_ID_EXISTS', `${at} create 的 id 已存在: ${edit.id}`));
        plan.memoryWrites.push({ edit, file, block: null, before: null });
      } else {
        if (!edit.id) { errors.push(fail('E_NO_ID', `${at}.id 必填`)); continue; }
        if (!block) { errors.push(fail('E_ID_NOT_FOUND', `${at} ${edit.action} 的 id 不存在: ${edit.id}`)); continue; }
        if (edit.action === 'update') {
          if (!edit.content) { errors.push(fail('E_MISSING_FIELDS', `${at} update 需要 content`)); continue; }
          if (!edit.before || !edit.before.sha256) {
            errors.push(fail('E_MISSING_BEFORE', `${at} update 必须带 before.sha256`));
            continue;
          }
          if (!edit.after || !edit.after.sha256) {
            errors.push(fail('E_MISSING_AFTER', `${at} update 必须带 after.sha256`));
            continue;
          }
          const vf = Number(edit.version_from);
          const vt = Number(edit.version_to);
          if (!Number.isFinite(vf) || !Number.isFinite(vt) || vt !== vf + 1) {
            errors.push(fail('E_VERSION_MISMATCH', `${at} version_to 必须等于 version_from + 1`));
            continue;
          }
        }
        const currentHash = sha256(block.text);
        if (edit.before && edit.before.sha256 && edit.before.sha256 !== currentHash) {
          errors.push(fail('E_ENTRY_CHANGED', `${at} entry changed during planning (期望 ${edit.before.sha256.slice(0, 12)}… 实际 ${currentHash.slice(0, 12)}…)`));
          continue;
        }
        plan.memoryWrites.push({ edit, file, block, before: block.text });
      }
    }

    if (edit.kind === 'experience') {
      const found = edit.id ? findExperience(edit.id) : null;
      if (edit.action === 'create') {
        if (!edit.id) { errors.push(fail('E_NO_ID', `${at}.id 必填`)); continue; }
        if (!edit.title || !edit.content) { errors.push(fail('E_MISSING_FIELDS', `${at} create 需要 title(→scenario) + content(→lesson)`)); continue; }
        if (!Array.isArray(edit.provenance) || edit.provenance.length === 0) {
          errors.push(fail('E_NO_PROVENANCE', `${at}.provenance 必填（EXPERIENCE 红线）`));
          continue;
        }
        if (!edit.expiry) { errors.push(fail('E_NO_EXPIRY', `${at}.expiry 必填（ISO 日期或 never）`)); continue; }
        if (!edit.side_effects) { errors.push(fail('E_NO_SIDE_EFFECTS', `${at}.side_effects 必填（none 也要写）`)); continue; }
        if (found) errors.push(fail('E_ID_EXISTS', `${at} create 的 id 已存在: ${edit.id}`));
        const candidate = {
          id: edit.id,
          scope: edit.experience_scope || 'skill',
          scenario: edit.title,
          lesson: edit.content,
          provenance: edit.provenance,
          expiry: normalizeExpiry(edit.expiry),
          side_effects: normalizeSideEffects(edit.side_effects),
        };
        const v = exp.validateEntry(candidate);
        if (!v.valid) {
          for (const e of v.errors) errors.push(fail(e.code, `${at} EXPERIENCE 校验拒绝: ${e.message}`));
          continue;
        }
        plan.experienceWrites.push({ edit, file: null, found: null, before: null });
      } else {
        if (!edit.id) { errors.push(fail('E_NO_ID', `${at}.id 必填`)); continue; }
        if (!found) { errors.push(fail('E_ID_NOT_FOUND', `${at} ${edit.action} 的 id 不存在: ${edit.id}`)); continue; }
        if (edit.action === 'update') {
          if (!edit.content) { errors.push(fail('E_MISSING_FIELDS', `${at} update 需要 content`)); continue; }
          if (!edit.before || !edit.before.sha256) {
            errors.push(fail('E_MISSING_BEFORE', `${at} update 必须带 before.sha256`));
            continue;
          }
          const vf = Number(edit.version_from);
          const vt = Number(edit.version_to);
          if (!Number.isFinite(vf) || !Number.isFinite(vt) || vt !== vf + 1) {
            errors.push(fail('E_VERSION_MISMATCH', `${at} version_to 必须等于 version_from + 1`));
            continue;
          }
        }
        const currentHash = sha256(found.text);
        if (edit.before && edit.before.sha256 && edit.before.sha256 !== currentHash) {
          errors.push(fail('E_ENTRY_CHANGED', `${at} entry changed during planning`));
          continue;
        }
        plan.experienceWrites.push({ edit, file: found.file, found, before: found.text });
      }
    }

    if (edit.kind === 'skill') {
      if (edit.action !== 'create') {
        errors.push(fail('E_UNSUPPORTED_ACTION', `${at} skill 仅支持 create（改技能属新事件）`));
        continue;
      }
      if (!edit.id || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(edit.id)) {
        errors.push(fail('E_BAD_SKILL_NAME', `${at}.id 必须是 1-64 位小写字母/数字/._-`));
        continue;
      }
      if (!Array.isArray(edit.provenance) || edit.provenance.length === 0) {
        errors.push(fail('E_NO_PROVENANCE', `${at}.provenance 必填（须含 exp:<id> 指向经验来源）`));
        continue;
      }
      if (!edit.provenance.some((x) => typeof x === 'string' && /^exp:[\w.-]+$/.test(x))) {
        errors.push(fail('E_NO_EXPERIENCE_SOURCE', `${at}.provenance 必须含至少一个 exp:<id>（C6 只从经验晋升）`));
        continue;
      }
      if (!edit.verification || !edit.verification.command || !edit.verification.evidence) {
        errors.push(fail('E_NO_VERIFICATION', `${at}.verification 必填（command + evidence），无验证不晋升`));
        continue;
      }
      if (!edit.verification.mutation || !edit.verification.mutation.command) {
        errors.push(fail('E_NO_MUTATION', `${at}.verification.mutation 必填（须证明测试能红）`));
        continue;
      }
      if (!edit.side_effects) {
        errors.push(fail('E_NO_SIDE_EFFECTS', `${at}.side_effects 必填（none 也要写）`));
        continue;
      }
      const files = Array.isArray(edit.files) ? edit.files : [];
      if (files.length === 0) {
        errors.push(fail('E_NO_FILES', `${at}.files 不能为空`));
        continue;
      }
      if (!files.some((f) => f && f.path === 'SKILL.md')) {
        errors.push(fail('E_NO_SKILL_MD', `${at}.files 必须包含 SKILL.md`));
        continue;
      }
      let fileErr = false;
      for (const f of files) {
        if (!f || typeof f.path !== 'string' || !f.path.trim()) {
          errors.push(fail('E_BAD_FILE', `${at}.files 每项需 path + content`)); fileErr = true; break;
        }
        const norm = path.normalize(f.path);
        if (path.isAbsolute(f.path) || norm.startsWith('..') || norm.includes('..' + path.sep)) {
          errors.push(fail('E_UNSAFE_PATH', `${at} 非法路径（禁止绝对路径与 ..）：${f.path}`)); fileErr = true; break;
        }
        if (typeof f.content !== 'string') {
          errors.push(fail('E_BAD_FILE', `${at} ${f.path} 的 content 必须是字符串`)); fileErr = true; break;
        }
        if (Buffer.byteLength(f.content, 'utf8') > MAX_SKILL_FILE_BYTES) {
          errors.push(fail('E_TOO_LONG', `${at} ${f.path} 超过 ${MAX_SKILL_FILE_BYTES} 字节`)); fileErr = true; break;
        }
      }
      if (fileErr) continue;

      const dir = path.join(SKILLS_ROOT, edit.id);
      if (fs.existsSync(dir)) {
        const marker = path.join(dir, '.csb-refine.json');
        if (!fs.existsSync(marker)) {
          errors.push(fail('E_TARGET_EXISTS', `${at} 目标目录已存在且非 refine 产物（手写技能保护）：${dir}`));
        } else {
          errors.push(fail('E_ID_EXISTS', `${at} 技能已晋升过：${edit.id}`));
        }
        continue;
      }
      plan.skillWrites.push({ edit, dir });
    }
  }

  return { errors, plan };
}

// ── 落盘 ────────────────────────────────────────────────

function buildMemoryBlock(edit) {
  const ts = nowIso();
  const fields = [
    `id: "${edit.id}"`,
    `type: ${edit.memory_type || 'conversation'}`,
    `timestamp: "${ts}"`,
    `source: refine`,
    `confidence: ${edit.confidence || 'medium'}`,
    `tags: [${(edit.tags || ['refine']).join(', ')}]`,
    `visibility: ${edit.visibility || 'public'}`,
    `structural_weight: 0`,
    `is_core_identity: false`,
    `affective_tag: {"warmth":0.5,"significance":0.5,"emotion":"neutral"}`,
    `provenance: ${JSON.stringify(edit.provenance || [])}`,
    `access_count: 0`,
    `last_access: "${ts}"`,
    `version: 1`,
    `title: ${JSON.stringify(edit.title)}`,
  ];
  if (edit.expiry) fields.push(`expiry: ${JSON.stringify(edit.expiry)}`);
  if (edit.side_effects) fields.push(`side_effects: ${JSON.stringify(edit.side_effects)}`);
  return `---\n${fields.join('\n')}\n---\n\n${edit.content}`;
}

function applyMemoryWrite({ edit, file, block, before }) {
  return withFileLock(file, () => {
    const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    const chunks = text ? splitMemoryChunks(text) : [];

    if (edit.action === 'create') {
      const existing = findMemoryBlock(chunks, edit.id);
      if (existing) throw new Error(`E_ID_EXISTS: ${edit.id}`);
      const newBlock = buildMemoryBlock(edit);
      const next = text ? `${text.replace(/\s+$/, '')}\n\n${newBlock}\n` : `${newBlock}\n`;
      atomicWriteFileSync(file, next);
      return { after: newBlock };
    }

    const idx = chunks.findIndex((c) => c.isBlock && c.id === edit.id);
    if (idx < 0) throw new Error(`E_ID_NOT_FOUND: ${edit.id}`);
    const current = chunks[idx];
    if (before !== null && sha256(current.text) !== sha256(before)) {
      throw new Error('E_ENTRY_CHANGED');
    }

    if (edit.action === 'update') {
      const next = rebuildBlock(current, {
        content: edit.content,
        frontPatch: {
          version: String(Number(edit.version_to)),
          last_access: `"${nowIso()}"`,
          ...(edit.provenance ? { provenance: JSON.stringify(edit.provenance) } : {}),
          ...(edit.expiry ? { expiry: JSON.stringify(edit.expiry) } : {}),
          ...(edit.side_effects ? { side_effects: JSON.stringify(edit.side_effects) } : {}),
        },
      });
      chunks[idx] = { ...current, text: next };
      atomicWriteFileSync(file, chunks.map((c) => c.text).join('\n\n'));
      return { after: next };
    }

    if (edit.action === 'deprecate') {
      const next = rebuildBlock(current, {
        content: current.content.replace(/\s+$/, ''),
        frontPatch: { deprecated: 'true', deprecated_at: `"${nowIso()}"` },
      });
      chunks[idx] = { ...current, text: next };
      atomicWriteFileSync(file, chunks.map((c) => c.text).join('\n\n'));
      return { after: next };
    }

    throw new Error(`E_BAD_ACTION: ${edit.action}`);
  });
}

function applyExperienceWrite({ edit, file, found, before }) {
  if (edit.action === 'create') {
    const dir = EXPERIENCE_DIR;
    fs.mkdirSync(dir, { recursive: true });
    const month = (nowIso()).slice(0, 7);
    const target = path.join(dir, `${month}.jsonl`);
    const body = {
      id: edit.id,
      ts: nowIso(),
      scope: edit.experience_scope || 'skill',
      scenario: edit.title,
      lesson: edit.content,
      provenance: edit.provenance,
      expiry: normalizeExpiry(edit.expiry),
      side_effects: normalizeSideEffects(edit.side_effects),
      confidence: edit.confidence || 'medium',
      derived_from: edit.derived_from || [],
      version: 1,
    };
    const record = { ...body, hash: sha256(JSON.stringify(body)) };
    withFileLock(target, () => appendLineSync(target, JSON.stringify(record)));
    return { after: JSON.stringify(record) };
  }

  return withFileLock(file, () => {
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    const i = lines.findIndex((l) => {
      if (!l.trim()) return false;
      try { return JSON.parse(l).id === edit.id; } catch { return false; }
    });
    if (i < 0) throw new Error(`E_ID_NOT_FOUND: ${edit.id}`);
    if (before !== null && sha256(lines[i]) !== sha256(before)) throw new Error('E_ENTRY_CHANGED');

    const rec = JSON.parse(lines[i]);
    if (edit.action === 'update') {
      rec.lesson = edit.content;
      if (edit.provenance) rec.provenance = edit.provenance;
      if (edit.expiry) rec.expiry = edit.expiry;
      if (edit.side_effects) rec.side_effects = edit.side_effects;
      rec.version = Number(edit.version_to);
      delete rec.hash;
      rec.hash = experienceHash(rec);
    } else if (edit.action === 'deprecate') {
      rec.deprecated = true;
      rec.deprecated_at = nowIso();
      delete rec.hash;
      rec.hash = experienceHash(rec);
    } else {
      throw new Error(`E_BAD_ACTION: ${edit.action}`);
    }
    lines[i] = JSON.stringify(rec);
    atomicWriteFileSync(file, lines.join('\n'));
    return { after: lines[i] };
  });
}


function applySkillWrite({ edit, dir }) {
  fs.mkdirSync(dir, { recursive: true });
  const written = [];
  for (const f of edit.files) {
    const target = path.join(dir, f.path);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    atomicWriteFileSync(target, f.content);
    written.push(f.path);
  }
  const meta = {
    id: edit.id,
    origin: 'refine',
    promotedAt: nowIso(),
    provenance: edit.provenance,
    verification: edit.verification,
    expiry: edit.expiry || 'never',
    side_effects: edit.side_effects,
  };
  atomicWriteFileSync(path.join(dir, '.csb-refine.json'), JSON.stringify(meta, null, 2) + '\n');
  return { after: JSON.stringify(meta), files: written };
}

function trashSkillDir(dir, id) {
  const trash = path.join(UNDO_DIR, 'trash');
  fs.mkdirSync(trash, { recursive: true });
  const target = path.join(trash, `${id}-${Date.now()}`);
  fs.renameSync(dir, target);
  return target;
}

function appendHistory(event) {
  withFileLock(HISTORY, () => appendLineSync(HISTORY, JSON.stringify(event)));
}

function readHistory() {
  if (!fs.existsSync(HISTORY)) return [];
  return fs.readFileSync(HISTORY, 'utf8').split('\n').filter(Boolean)
    .map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter(Boolean);
}

function saveUndo(eventId, snapshots) {
  fs.mkdirSync(UNDO_DIR, { recursive: true });
  const file = path.join(UNDO_DIR, `${eventId}.json`);
  atomicWriteFileSync(file, JSON.stringify({ eventId, at: nowIso(), snapshots }, null, 2));
  return file;
}

function loadUndo(eventId) {
  const file = path.join(UNDO_DIR, `${eventId}.json`);
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function pruneUndo() {
  if (!fs.existsSync(UNDO_DIR)) return;
  const cutoff = Date.now() - UNDO_RETENTION_DAYS * 86400 * 1000;
  for (const f of fs.readdirSync(UNDO_DIR)) {
    const p = path.join(UNDO_DIR, f);
    try { if (fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p); } catch { /* best-effort */ }
  }
}

function recordEvolution(event) {
  raw.appendEvolution({
    id: `evo_refine_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
    action: 'refine',
    refine_id: event.id,
    scope: event.scope,
    edits: event.edits.length,
    rollback_of: event.rollbackOf || undefined,
    intent: event.trigger,
    outcome: 'success',
  });
}


// ── W2 评审闸门（shadow 默认，只记不拦） ────────────────

/**
 * 读取并判定评审结论。
 * 模式（env CSB_REFINE_REVIEW_MODE）：
 *   off      不读评审，历史里记 status=off
 *   shadow   读但不拦（默认）——D3：先攒两周数据
 *   enforce  decision !== 'pass' 则拒绝
 */
function loadReviewFor(ev, args) {
  const mode = String(process.env.CSB_REFINE_REVIEW_MODE || 'shadow').toLowerCase();
  const base = { mode, shadow: mode !== 'enforce' };
  if (mode === 'off') return { ...base, status: 'off', decision: 'off', errors: [] };

  let file = getOpt(args, '--review');
  if ((!file || file === '-') && process.env.CSB_REFINE_REVIEW) file = process.env.CSB_REFINE_REVIEW;
  if (!file || file === '-') return { ...base, status: 'missing', decision: 'missing', errors: [] };

  let verdict;
  try {
    verdict = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return { ...base, status: 'invalid', decision: 'invalid', errors: [fail('E_REVIEW_UNREADABLE', e.message)] };
  }

  const r = reviewLib.validateVerdict(verdict, ev);
  const v = verdict && verdict.verifier ? {
    model: verdict.verifier.model,
    providerModelId: verdict.verifier.providerModelId,
    host: verdict.verifier.host,
  } : null;
  return { ...base, status: r.decision, decision: r.decision, errors: r.errors, verifier: v };
}

// ── 命令实现 ────────────────────────────────────────────

function cmdDryRun(ev, args) {
  const { errors, plan } = validateEvent(ev);
  const review = loadReviewFor(ev, args);
  const verdict = {
    ok: errors.length === 0,
    event: ev.id || null,
    scope: ev.scope,
    edits: Array.isArray(ev.edits) ? ev.edits.length : 0,
    errors,
    review: { mode: review.mode, status: review.status, shadow: review.shadow, errors: review.errors },
    resolved: plan ? {
      memory: plan.memoryWrites.map((w) => ({ action: w.edit.action, id: w.edit.id, agent: w.edit.agent })),
      experience: plan.experienceWrites.map((w) => ({ action: w.edit.action, id: w.edit.id })),
    } : null,
  };
  console.log(JSON.stringify(verdict, null, 2));
  return errors.length === 0 ? EXIT_OK : EXIT_REJECT;
}

function cmdApply(ev, args) {
  const review = loadReviewFor(ev, args);
  if (review.mode === 'enforce' && review.decision !== 'pass') {
    console.error(JSON.stringify({
      ok: false,
      errors: [fail('E_REVIEW_BLOCKED', `评审未通过（decision=${review.decision}），enforce 模式拒绝落盘`)],
      review,
    }, null, 2));
    return EXIT_REJECT;
  }
  const chainBefore = raw.verifyEvolution();
  if (!chainBefore.valid) {
    console.error(JSON.stringify({ ok: false, errors: [fail('E_CHAIN_BROKEN', `哈希链在写入前已断: ${chainBefore.reason} @${chainBefore.brokenAt}`)] }, null, 2));
    return EXIT_REJECT;
  }

  const { errors, plan } = validateEvent(ev, { forApply: true });
  if (errors.length) {
    console.error(JSON.stringify({ ok: false, errors }, null, 2));
    return EXIT_REJECT;
  }

  const id = ev.id || refId();
  const snapshots = [];
  const applied = [];

  try {
    for (const w of plan.memoryWrites) {
      const r = applyMemoryWrite(w);
      applied.push({ kind: 'memory', id: w.edit.id, agent: w.edit.agent, file: w.file, before: w.before, after: r.after });
      snapshots.push({ kind: 'memory', id: w.edit.id, agent: w.edit.agent, file: w.file, blockTextBefore: w.before, created: w.edit.action === 'create' });
    }
    for (const w of plan.experienceWrites) {
      const r = applyExperienceWrite(w);
      applied.push({ kind: 'experience', id: w.edit.id, file: w.file || null, before: w.before, after: r.after });
      snapshots.push({ kind: 'experience', id: w.edit.id, file: w.file || null, lineBefore: w.before, created: w.edit.action === 'create' });
    }
    for (const w of plan.skillWrites) {
      const r = applySkillWrite(w);
      applied.push({ kind: 'skill', id: w.edit.id, file: w.dir, before: null, after: r.after });
      snapshots.push({ kind: 'skill', id: w.edit.id, dir: w.dir, files: r.files, created: true });
    }
  } catch (e) {
    restoreSnapshots(snapshots);
    console.error(JSON.stringify({ ok: false, errors: [fail('E_APPLY_FAILED', e.message)], rolledBack: true }, null, 2));
    return EXIT_REJECT;
  }

  const undoFile = saveUndo(id, snapshots);

  const record = {
    id,
    ts: nowIso(),
    trigger: ev.trigger,
    scope: ev.scope,
    summary: ev.summary,
    rationale: ev.rationale || '',
    evidence: ev.evidence,
    expectedOutcome: ev.expectedOutcome,
    edits: applied.map((a) => ({
      action: ev.edits.find((x) => x.id === a.id && x.kind === a.kind)?.action,
      kind: a.kind,
      id: a.id,
      before: a.before === null ? null : { sha256: sha256(a.before), len: Buffer.byteLength(a.before || '') },
      after: { sha256: sha256(a.after), len: Buffer.byteLength(a.after || ''), diff: diffSummary(a.before, a.after) },
    })),
    applied: true,
    rollbackOf: ev.rollbackOf || null,
    needs_manual: false,
    undo: path.relative(REPO, undoFile),
    review: { mode: review.mode, status: review.status, decision: review.decision, shadow: review.shadow, verifier: review.verifier || null, errors: review.errors },
    anchor: ev.anchor || { kind: 'none' },
    prevAnchor: ev.prevAnchor || null,
    l3: ev.l3 || undefined,
    proposedBy: ev.proposedBy || undefined,
    developer: ev.developer || undefined,
  };

  try {
    recordEvolution(record);
    const chainAfter = raw.verifyEvolution();
    if (!chainAfter.valid) throw new Error(`哈希链写入后校验失败: ${chainAfter.reason} @${chainAfter.brokenAt}`);
    appendHistory(record);
  } catch (e) {
    restoreSnapshots(snapshots);
    try { fs.unlinkSync(undoFile); } catch { /* noop */ }
    console.error(JSON.stringify({ ok: false, errors: [fail('E_CHAIN_BROKEN', e.message)], rolledBack: true }, null, 2));
    return EXIT_REJECT;
  }

  pruneUndo();
  console.log(JSON.stringify({ ok: true, id, applied: record.edits.length, undo: record.undo, review: record.review }, null, 2));
  return EXIT_OK;
}

function diffSummary(before, after) {
  if (before === null) return 'create';
  const a = String(before).split('\n');
  const b = String(after).split('\n');
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  let j = 0;
  while (j < a.length - i && j < b.length - i && a[a.length - 1 - j] === b[b.length - 1 - j]) j++;
  const removed = a.slice(i, a.length - j).join('\n');
  const added = b.slice(i, b.length - j).join('\n');
  const s = `-${removed.slice(0, 900)}\n+${added.slice(0, 900)}`;
  return s.length > 2000 ? s.slice(0, 2000) + '…' : s;
}

function restoreSnapshots(snapshots) {
  for (const s of [...snapshots].reverse()) {
    try {
      if (s.kind === 'memory') {
        const file = s.file;
        const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
        const chunks = text ? splitMemoryChunks(text) : [];
        const idx = chunks.findIndex((c) => c.isBlock && c.id === s.id);
        if (idx < 0) continue;
        if (s.created) {
          chunks[idx] = { ...chunks[idx], text: rebuildBlock(chunks[idx], { content: chunks[idx].content.replace(/\s+$/, ''), frontPatch: { deprecated: 'true', deprecated_at: `"${nowIso()}"` } }) };
        } else if (s.blockTextBefore !== null) {
          chunks[idx] = { ...chunks[idx], text: s.blockTextBefore };
        }
        withFileLock(file, () => atomicWriteFileSync(file, chunks.map((c) => c.text).join('\n\n')));
      } else if (s.kind === 'skill') {
        if (s.created && fs.existsSync(s.dir)) trashSkillDir(s.dir, s.id);
      } else if (s.kind === 'experience') {
        const file = s.file || (s.created ? path.join(EXPERIENCE_DIR, `${nowIso().slice(0, 7)}.jsonl`) : null);
        if (!file || !fs.existsSync(file)) continue;
        const lines = fs.readFileSync(file, 'utf8').split('\n');
        const i = lines.findIndex((l) => { try { return l.trim() && JSON.parse(l).id === s.id; } catch { return false; } });
        if (i < 0) continue;
        if (s.created) {
          const rec = JSON.parse(lines[i]);
          rec.deprecated = true;
          rec.deprecated_at = nowIso();
          delete rec.hash;
          rec.hash = sha256(JSON.stringify(rec));
          lines[i] = JSON.stringify(rec);
        } else if (s.lineBefore !== null) {
          lines[i] = s.lineBefore;
        }
        withFileLock(file, () => atomicWriteFileSync(file, lines.join('\n')));
      }
    } catch (e) {
      console.error(`[refine] 回滚快照失败 ${s.kind}:${s.id}: ${e.message}`);
    }
  }
}

function cmdRollback(id) {
  const history = readHistory();
  const original = history.find((h) => h.id === id && h.applied && !h.rollbackOf);
  if (!original) {
    console.error(JSON.stringify({ ok: false, errors: [fail('E_NOT_FOUND', `找不到可回滚事件: ${id}`)] }, null, 2));
    return EXIT_REJECT;
  }
  if (history.some((h) => h.rollbackOf === id)) {
    console.error(JSON.stringify({ ok: false, errors: [fail('E_ALREADY_ROLLED_BACK', `${id} 已回滚过`)] }, null, 2));
    return EXIT_REJECT;
  }

  const undo = loadUndo(id);
  if (!undo) {
    const rec = {
      id: refId(),
      ts: nowIso(),
      trigger: 'manual',
      scope: original.scope,
      summary: `回滚 ${id} 失败：undo 快照缺失`,
      rationale: 'undo missing',
      evidence: [`file:${path.relative(REPO, HISTORY)}:1`],
      expectedOutcome: '人工核对',
      edits: [],
      applied: false,
      rollbackOf: id,
      needs_manual: true,
      anchor: { kind: 'none' },
    };
    appendHistory(rec);
    console.error(JSON.stringify({ ok: false, needs_manual: true, errors: [fail('E_NEEDS_MANUAL', 'undo 快照缺失或已过期，不能假装回滚成功')] }, null, 2));
    return EXIT_REJECT;
  }

  // 反演：update/deprecate 写回 before；create → deprecate
  for (const s of [...undo.snapshots].reverse()) {
    if (s.kind === 'memory') {
      const file = s.file;
      if (!fs.existsSync(file)) throw new Error(`E_NEEDS_MANUAL: 文件不存在 ${file}`);
      withFileLock(file, () => {
        const text = fs.readFileSync(file, 'utf8');
        const chunks = splitMemoryChunks(text);
        const idx = chunks.findIndex((c) => c.isBlock && c.id === s.id);
        if (idx < 0) throw new Error(`E_NEEDS_MANUAL: 目标块不存在 ${s.id}`);
        if (s.created) {
          chunks[idx] = { ...chunks[idx], text: rebuildBlock(chunks[idx], { content: chunks[idx].content.replace(/\s+$/, ''), frontPatch: { deprecated: 'true', deprecated_at: `"${nowIso()}"` } }) };
        } else if (s.blockTextBefore !== null) {
          chunks[idx] = { ...chunks[idx], text: s.blockTextBefore };
        }
        atomicWriteFileSync(file, chunks.map((c) => c.text).join('\n\n'));
      });
    } else if (s.kind === 'skill') {
      if (!fs.existsSync(s.dir)) {
        // 已被人工移除，等同于已回滚
        continue;
      }
      trashSkillDir(s.dir, s.id);
    } else if (s.kind === 'experience') {
      const file = s.file;
      if (!file || !fs.existsSync(file)) throw new Error(`E_NEEDS_MANUAL: 文件不存在 ${file}`);
      withFileLock(file, () => {
        const lines = fs.readFileSync(file, 'utf8').split('\n');
        const i = lines.findIndex((l) => { try { return l.trim() && JSON.parse(l).id === s.id; } catch { return false; } });
        if (i < 0) throw new Error(`E_NEEDS_MANUAL: 目标条目不存在 ${s.id}`);
        if (s.created) {
          const rec = JSON.parse(lines[i]);
          rec.deprecated = true;
          rec.deprecated_at = nowIso();
          delete rec.hash;
          rec.hash = sha256(JSON.stringify(rec));
          lines[i] = JSON.stringify(rec);
        } else if (s.lineBefore !== null) {
          lines[i] = s.lineBefore;
        }
        atomicWriteFileSync(file, lines.join('\n'));
      });
    }
  }

  const rec = {
    id: refId(),
    ts: nowIso(),
    trigger: 'manual',
    scope: original.scope,
    summary: `回滚 ${id}`,
    rationale: `rollback of ${id}`,
    evidence: [`file:${path.relative(REPO, HISTORY)}:1`],
    expectedOutcome: '原条目恢复，history 追加 rollbackOf',
    edits: original.edits.map((e) => ({ action: e.action, kind: e.kind, id: e.id, before: e.after, after: e.before })),
    applied: true,
    rollbackOf: id,
    needs_manual: false,
    anchor: { kind: 'none' },
  };
  recordEvolution(rec);
  const chain = raw.verifyEvolution();
  if (!chain.valid) {
    console.error(JSON.stringify({ ok: false, errors: [fail('E_CHAIN_BROKEN', `回滚后哈希链断裂: ${chain.reason}`)] }, null, 2));
    return EXIT_REJECT;
  }
  appendHistory(rec);
  console.log(JSON.stringify({ ok: true, id: rec.id, rollbackOf: id }, null, 2));
  return EXIT_OK;
}

function cmdList(args) {
  const json = args.includes('--json');
  const si = args.indexOf('--since');
  let cutoff = 0;
  if (si >= 0) {
    const v = args[si + 1] || '';
    const m = v.match(/^(\d+)([dhm])$/);
    if (m) {
      const mult = m[2] === 'd' ? 86400000 : m[2] === 'h' ? 3600000 : 60000;
      cutoff = Date.now() - Number(m[1]) * mult;
    }
  }
  const rows = readHistory().filter((h) => new Date(h.ts).getTime() >= cutoff);
  if (json) {
    console.log(JSON.stringify(rows, null, 2));
  } else {
    if (!rows.length) console.log('（无 refine 事件）');
    for (const r of rows) {
      console.log(`${r.ts}  ${r.id}  ${r.applied ? 'APPLIED' : 'REJECTED'}${r.rollbackOf ? `  rollbackOf=${r.rollbackOf}` : ''}  ${r.scope}  ${r.summary}`);
    }
  }
  return EXIT_OK;
}

function main(argv) {
  const args = argv.slice(2);
  try {
    if (args.includes('--dry-run')) return cmdDryRun(readJsonInput(getOpt(args, '--input')), args);
    if (args.includes('--apply')) return cmdApply(readJsonInput(getOpt(args, '--input')), args);
    if (args.includes('--rollback')) {
      const i = args.indexOf('--rollback');
      return cmdRollback(args[i + 1]);
    }
    if (args.includes('--list')) return cmdList(args);
    console.error('用法: node refine.mjs --dry-run|--apply [--input <json|->] | --rollback <id> | --list [--json] [--since 7d]');
    return EXIT_ERROR;
  } catch (e) {
    console.error(JSON.stringify({ ok: false, errors: [fail('E_INTERNAL', e.message)] }, null, 2));
    return EXIT_ERROR;
  }
}

function getOpt(args, name) {
  const i = args.indexOf(name);
  if (i < 0) return '-';
  return args[i + 1] || '-';
}

process.exit(main(process.argv));
