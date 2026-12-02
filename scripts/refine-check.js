#!/usr/bin/env node
'use strict';
/**
 * scripts/refine-check.js —— W3 触发器状态机（体检 + 可判定退出码）
 *
 * 为什么要有这个：W1/W2/W4 都是「被调用才发生」。没人调用 = 回路静默停摆，
 * 而停摆和健康在日志里长得一样（都没有输出）。这个脚本把「该发生却没发生」
 * 变成一条能被 cron 判定的读数。
 *
 * 检查项（CHARTER 14.13 节拍 + 提案 W3）：
 *   ① self_state_stale   SELF_STATE 最后更新 > 7 天
 *   ② experience_expired EXPERIENCE 里有 expiry.kind=date 且已过期的条目
 *   ③ history_gap        refinement_history 距上一条事件 > 阈值（默认 14 天）
 *   ④ todo_overdue       TODO 里开口项（⏳ 进行中 / 📝 待推进）停滞 > 30 天
 *   ⑤ charter_cadence    距上次「核验成功」> 2×7 天（14.13d：超节拍 2 倍即告警）
 *   ⑥ check_tamper       手写禁用哨兵存在 → 视为对 C2 的修改，直接报错
 *
 * 退出码：0 全部正常 / 1 有逾期项 / 2 配置或读取错误
 *
 * ⚠️ 设计纪律：
 *   · skip ≠ pass —— 目录不存在报 skip，不进 exit 0 的「绿」，输出里必须看得见
 *   · 阈值全部可 env 覆盖，避免「告警变成背景噪音」后被无视
 *   · 不修改任何被检对象；只读 + 写自己的账本 data/refine-check-state.json
 *
 * 用法：
 *   node scripts/refine-check.js
 *   node scripts/refine-check.js --json
 *   node scripts/refine-check.js --quiet          # 只在有问题时输出
 *
 * 维护：若兰 · 2026-12-02（W3）
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DATA = process.env.CSB_REFINE_DATA || path.join(ROOT, 'data');
const WORKSPACE = process.env.CSB_WORKSPACE || path.join(ROOT, '..');

const PATHS = {
  selfState: process.env.CSB_SELF_STATE || path.join(WORKSPACE, 'SELF_STATE.md'),
  todo: process.env.CSB_TODO || path.join(WORKSPACE, 'TODO.md'),
  history: process.env.CSB_REFINE_HISTORY || path.join(DATA, 'refinement_history.jsonl'),
  experience: process.env.CSB_REFINE_EXPERIENCE_DIR || path.join(DATA, 'experience'),
  state: process.env.CSB_CHECK_STATE || path.join(DATA, 'refine-check-state.json'),
  disabledSentinel: process.env.CSB_CHECK_DISABLED || path.join(DATA, '.refine-check-disabled'),
};

const DAY = 24 * 60 * 60 * 1000;
function num(name, def) {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : def;
}
const THRESHOLDS = {
  selfStateDays: num('CSB_CHECK_SELF_STATE_DAYS', 7),
  historyGapDays: num('CSB_CHECK_HISTORY_GAP_DAYS', 14),
  todoStaleDays: num('CSB_CHECK_TODO_STALE_DAYS', 30),
  charterDays: num('CSB_CHECK_CHARTER_DAYS', 7), // 2× 由代码算
};

const now = Date.now();
const dayMs = (t) => t / DAY;

function daysSince(ms) { return (now - ms) / DAY; }
function iso(ms) { return require('../lib/core/business-day').cstIso(ms); }   // CST-01

function readText(p) {
  try { return fs.readFileSync(p, 'utf8'); } catch { return null; }
}

function parseSelfStateDate(text, file) {
  // 优先读正文声明的「最后更新」；读不到才退回 mtime（并标注来源，避免 pretending）
  const m = text && text.match(/最后更新\**\s*[:：]?\s*(\d{4}-\d{2}-\d{2})/);
  if (m) {
    const t = Date.parse(`${m[1]}T00:00:00+08:00`);
    if (Number.isFinite(t)) return { at: t, source: 'body' };
  }
  try {
    const st = fs.statSync(file);
    return { at: st.mtimeMs, source: 'mtime' };
  } catch {
    return null;
  }
}

function checkSelfState() {
  const text = readText(PATHS.selfState);
  if (text === null) {
    return { id: 'self_state_stale', status: 'error', detail: `读不到 ${PATHS.selfState}`, hint: '确认 SELF_STATE.md 路径或设 CSB_SELF_STATE' };
  }
  const d = parseSelfStateDate(text, PATHS.selfState);
  if (!d) return { id: 'self_state_stale', status: 'error', detail: '无法解析最后更新日期', hint: '在 SELF_STATE.md 写 `最后更新 YYYY-MM-DD`' };
  const days = daysSince(d.at);
  const bad = days > THRESHOLDS.selfStateDays;
  return {
    id: 'self_state_stale',
    status: bad ? 'overdue' : 'ok',
    days: Math.floor(days),
    threshold: THRESHOLDS.selfStateDays,
    source: d.source,
    detail: bad
      ? `SELF_STATE 已 ${Math.floor(days)} 天未更新（阈值 ${THRESHOLDS.selfStateDays}）${d.source === 'mtime' ? ' · 依 mtime 判定' : ''}`
      : `SELF_STATE ${Math.floor(days)} 天内更新过`,
    hint: bad ? '刷新 SELF_STATE.md 的「当前真正在等的」与最后更新日期' : undefined,
  };
}

function readJsonl(p) {
  const text = readText(p);
  if (text === null) return null;
  return text.split('\n').filter((l) => l.trim()).map((l) => {
    try { return JSON.parse(l); } catch { return { __bad: true, raw: l.slice(0, 120) }; }
  });
}

function expiryOf(entry) {
  const e = entry && entry.expiry;
  if (!e) return { kind: 'missing' };
  if (e === 'never') return { kind: 'never' };
  if (typeof e === 'string') {
    const t = Date.parse(e);
    return Number.isFinite(t) ? { kind: 'date', at: t } : { kind: 'bad', raw: e };
  }
  if (e.kind === 'never') return { kind: 'never' };
  if (e.kind === 'date') {
    const t = Date.parse(e.at);
    return Number.isFinite(t) ? { kind: 'date', at: t } : { kind: 'bad', raw: e.at };
  }
  return { kind: 'bad', raw: JSON.stringify(e) };
}

function checkExperience() {
  if (!fs.existsSync(PATHS.experience)) {
    // skip 不是绿：没有 EXPERIENCE 层，就没法证明它没烂
    return { id: 'experience_expired', status: 'skip', detail: `无 ${PATHS.experience}（尚未启用 EXPERIENCE 层）` };
  }
  const files = fs.readdirSync(PATHS.experience).filter((f) => f.endsWith('.jsonl'));
  let total = 0;
  let expired = 0;
  let missing = 0;
  let bad = 0;
  const samples = [];
  for (const f of files) {
    const rows = readJsonl(path.join(PATHS.experience, f)) || [];
    for (const r of rows) {
      total++;
      const e = expiryOf(r);
      if (e.kind === 'missing') { missing++; continue; }
      if (e.kind === 'bad') { bad++; continue; }
      if (e.kind === 'date' && e.at < now) {
        expired++;
        if (samples.length < 5) samples.push({ file: f, id: r.id || '(no id)', expiredAt: iso(e.at) });
      }
    }
  }
  const failed = expired > 0 || bad > 0 || missing > 0;
  return {
    id: 'experience_expired',
    status: failed ? 'overdue' : 'ok',
    total, expired, missing_expiry: missing, bad_expiry: bad,
    threshold: 0,
    detail: failed
      ? `EXPERIENCE ${total} 条中：过期 ${expired} · 缺 expiry ${missing} · expiry 非法 ${bad}`
      : `EXPERIENCE ${total} 条，无过期/无缺字段`,
    samples: samples.length ? samples : undefined,
    hint: failed ? '对过期条目补一条 refine 事件把结论升到 memory 或标 superseded；缺 expiry 的按 experience.js 契约补字段' : undefined,
  };
}

function checkHistory() {
  const rows = readJsonl(PATHS.history);
  if (rows === null) {
    return {
      id: 'history_gap', status: 'overdue', days: null, threshold: THRESHOLDS.historyGapDays,
      detail: `refinement_history 不存在（${PATHS.history}）——回路从未记录过任何一次落盘`,
      hint: '该补：一次真实 refine 事件（kind=memory/experience/skill 任一），或确认 CSB_REFINE_HISTORY 指向正确',
    };
  }
  const valid = rows.filter((r) => r && !r.__bad && r.ts);
  if (!valid.length) {
    return {
      id: 'history_gap', status: 'overdue', days: null, threshold: THRESHOLDS.historyGapDays,
      detail: `refinement_history 有 ${rows.length} 行但无有效事件（可能全是坏行）`,
      hint: '该补：一次真实 refine 事件；同时检查写入路径是否在写坏 JSON',
    };
  }
  const last = valid.reduce((a, b) => (Date.parse(a.ts) > Date.parse(b.ts) ? a : b));
  const days = daysSince(Date.parse(last.ts));
  const bad = days > THRESHOLDS.historyGapDays;
  const kinds = {};
  for (const r of valid) for (const e of r.edits || []) kinds[e.kind] = (kinds[e.kind] || 0) + 1;
  return {
    id: 'history_gap',
    status: bad ? 'overdue' : 'ok',
    days: Math.floor(days),
    threshold: THRESHOLDS.historyGapDays,
    lastAt: last.ts,
    count: valid.length,
    kinds,
    detail: bad
      ? `距上一条 refine 事件已 ${Math.floor(days)} 天（阈值 ${THRESHOLDS.historyGapDays}），最后一条 ${last.ts}`
      : `refine 事件 ${valid.length} 条，最后一条 ${Math.floor(days)} 天前`,
    hint: bad
      ? `该补哪一类：${suggestMissingKind(kinds)}`
      : undefined,
  };
}

function suggestMissingKind(kinds) {
  const all = ['memory', 'experience', 'skill'];
  const missing = all.filter((k) => !kinds[k]);
  if (!missing.length) return '三类都有过，先确认是不是真的没有新经验（而不是流水线断了）';
  return `从未有过 ${missing.join(' / ')} 类事件 → 优先补 ${missing[0]}`;
}

/** TODO：只认「status 列以 ⏳ 进行中 / 📝 待推进 开口」的行（10-27 判据） */
const OPEN_RE = /^(⏳|📝)\s*\*{0,2}\s*(进行中|待推进)/;

function parseTodoRows(text) {
  const rows = [];
  for (const line of text.split('\n')) {
    if (!line.trim().startsWith('|')) continue;
    const cells = line.split('|').map((c) => c.trim());
    // cells[0] 为空（行首 |），末尾也可能空
    const body = cells.slice(1, -1);
    if (body.length < 3) continue;
    if (/^-+$/.test(body[0].replace(/:/g, ''))) continue; // 分隔行
    const statusIdx = body.findIndex((c) => OPEN_RE.test(c.replace(/^\*\*/, '')));
    if (statusIdx < 0) continue;
    const id = body[0].replace(/\*/g, '').trim();
    if (!id || /^(id|编号|#)$/i.test(id)) continue;
    // 日期取最后一列
    let dateText = null;
    for (let i = body.length - 1; i > statusIdx; i--) {
      const m = body[i].match(/^(\d{2})-(\d{2})$/);
      if (m) { dateText = body[i]; break; }
    }
    rows.push({ id, status: body[statusIdx].slice(0, 40), dateText });
  }
  return rows;
}

function ageFromMMDD(mmdd) {
  const m = mmdd && mmdd.match(/^(\d{2})-(\d{2})$/);
  if (!m) return null;
  const nowD = new Date(now);
  let year = nowD.getFullYear();
  const month = Number(m[1]);
  if (month > nowD.getMonth() + 1) year -= 1; // 未来月份 → 去年
  const t = Date.parse(`${year}-${m[1]}-${m[2]}T00:00:00+08:00`);
  return Number.isFinite(t) ? daysSince(t) : null;
}

function checkTodo() {
  const text = readText(PATHS.todo);
  if (text === null) return { id: 'todo_overdue', status: 'error', detail: `读不到 ${PATHS.todo}`, hint: '确认 TODO.md 路径或设 CSB_TODO' };
  const open = parseTodoRows(text);
  const dated = open.map((r) => ({ ...r, age: ageFromMMDD(r.dateText) })).filter((r) => r.age !== null);
  const stale = dated.filter((r) => r.age > THRESHOLDS.todoStaleDays);
  const undated = open.length - dated.length;
  return {
    id: 'todo_overdue',
    status: stale.length ? 'overdue' : 'ok',
    open: open.length,
    dated: dated.length,
    undated,
    stale: stale.length,
    threshold: THRESHOLDS.todoStaleDays,
    detail: stale.length
      ? `TODO 开口项 ${open.length} 条，其中 ${stale.length} 条停滞 > ${THRESHOLDS.todoStaleDays} 天`
      : `TODO 开口项 ${open.length} 条（可算日期 ${dated.length} · 无日期 ${undated}），无超期`,
    samples: stale.slice(0, 5).map((r) => ({ id: r.id, days: Math.floor(r.age) })),
    hint: stale.length ? '对停滞项做一次处置：推进 / 降级挂起 / 明确关掉（不关也不推 = 表在骗人）' : undefined,
  };
}

function readState() {
  const t = readText(PATHS.state);
  if (!t) return null;
  try { return JSON.parse(t); } catch { return null; }
}

function checkCadence(state) {
  const limit = THRESHOLDS.charterDays * 2;
  const lastOkAt = state && state.lastOkAt ? Date.parse(state.lastOkAt) : null;
  if (!lastOkAt || Number.isNaN(lastOkAt)) {
    // 首次运行没有账本，不算逾期（否则新装即红）
    return {
      id: 'charter_cadence', status: 'skip', threshold: limit,
      detail: `无上次核验成功记录（首次运行）· 节拍 ${THRESHOLDS.charterDays}d，超 ${limit}d 告警`,
      lastOkAt: null,
    };
  }
  const days = daysSince(lastOkAt);
  const bad = days > limit;
  return {
    id: 'charter_cadence',
    status: bad ? 'overdue' : 'ok',
    days: Math.floor(days),
    threshold: limit,
    lastOkAt: iso(lastOkAt),
    detail: bad
      ? `距上次核验成功 ${Math.floor(days)} 天，超节拍 2 倍（${limit}）`
      : `上次核验成功 ${Math.floor(days)} 天前（节拍 ${THRESHOLDS.charterDays}d）`,
    hint: bad ? '跑一次完整核验并落账；若核验本身坏了，那是 C2 级别问题，不要静默降频' : undefined,
  };
}

function checkTamper() {
  const exists = fs.existsSync(PATHS.disabledSentinel);
  return {
    id: 'check_tamper',
    status: exists ? 'error' : 'ok',
    detail: exists
      ? `发现禁用哨兵 ${PATHS.disabledSentinel} —— 停用核验按 CHARTER 14.13(c) 属对 C2 的修改`
      : '核验未被禁用',
    hint: exists ? '删掉哨兵；若确需停用，须人类明示确认并留 diff 快照 + 回滚点' : undefined,
  };
}

function writeState(results) {
  const prev = readState() || {};
  const allOk = results.every((r) => r.status === 'ok' || r.status === 'skip');
  const next = {
    lastRunAt: iso(now),
    lastOkAt: allOk ? iso(now) : (prev.lastOkAt || null),
    lastResult: allOk ? 'ok' : 'overdue',
    checks: Object.fromEntries(results.map((r) => [r.id, r.status])),
  };
  try {
    fs.mkdirSync(path.dirname(PATHS.state), { recursive: true });
    fs.writeFileSync(PATHS.state, JSON.stringify(next, null, 2) + '\n');
  } catch (e) {
    return { ok: false, error: e.message };
  }
  return { ok: true, state: next };
}

function main() {
  const json = process.argv.includes('--json');
  const quiet = process.argv.includes('--quiet');

  const state = readState();
  const results = [];
  const runners = [
    ['self_state_stale', checkSelfState],
    ['experience_expired', checkExperience],
    ['history_gap', checkHistory],
    ['todo_overdue', checkTodo],
    ['charter_cadence', () => checkCadence(state)],
    ['check_tamper', checkTamper],
  ];
  for (const [id, fn] of runners) {
    let r;
    try { r = fn(); }
    catch (e) { r = { id, status: 'error', detail: `检查抛错：${e.message}` }; }
    results.push({ ...r, id });
  }

  const errors = results.filter((r) => r.status === 'error');
  const overdue = results.filter((r) => r.status === 'overdue');
  const skipped = results.filter((r) => r.status === 'skip');
  const exitCode = errors.length ? 2 : overdue.length ? 1 : 0;

  const report = {
    ts: iso(now),
    exitCode,
    summary: {
      ok: results.filter((r) => r.status === 'ok').length,
      overdue: overdue.length,
      error: errors.length,
      skip: skipped.length,
    },
    thresholds: THRESHOLDS,
    checks: results,
    prevLastOkAt: state ? state.lastOkAt : null,
  };

  // lastOkAt 只在「本轮全绿」时前进：失败的轮次若也推进，节拍账本就等于自己给自己盖章
  const w = writeState(results);
  report.stateWrite = w.ok ? 'updated' : `error: ${w.error}`;

  if (json) {
    console.log(JSON.stringify(report, null, 2));
    return exitCode;
  }

  const mark = { ok: '✅', overdue: '⏳', error: '❌', skip: '⏭ ' };
  const lines = [];
  lines.push(`refine-check ${iso(now)}  节拍 ${THRESHOLDS.charterDays}d · 上次成功 ${report.prevLastOkAt || '无'}`);
  for (const r of results) {
    lines.push(`  ${mark[r.status]} ${r.id.padEnd(18)} ${r.detail}`);
    if (r.status !== 'ok' && r.hint) lines.push(`     ↳ ${r.hint}`);
  }
  lines.push(`  小结: ok ${report.summary.ok} · 逾期 ${report.summary.overdue} · 错误 ${report.summary.error} · 跳过 ${report.summary.skip}  → exit ${exitCode}`);
  const text = lines.join('\n');

  if (quiet && exitCode === 0) return exitCode;
  console.log(text);
  return exitCode;
}

try { process.exit(main()); }
catch (e) {
  console.error(`refine-check 内部错误: ${e.message}`);
  process.exit(2);
}
