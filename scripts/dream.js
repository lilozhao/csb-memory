/**
 * dream.js — 🌙 做梦：底仓流水 → 蒸馏结论
 *
 * 对应 Cteno 视频的 dream 概念：夜里把白天的流水账整理成知识。
 * 协议依据：MEM-012 13.6 derived_from 硬字段（蒸馏结论必须可溯源到底仓）。
 *
 * 规则蒸馏（无需 LLM）：
 * - 读取指定日期 data/raw/ 流水
 * - 对未蒸馏（distilled_to 为空）的 decision/proposal/response/milestone 类流水
 * - 生成结构化结论记忆（core.add，带 derived_from）
 * - raw.link 自动封口（sealed）
 *
 * 用法：
 *   node scripts/dream.js                 # 蒸馏今天（默认 agent：若兰）
 *   node scripts/dream.js 2026-08-19      # 蒸馏指定日期
 *   node scripts/dream.js --agent 阿轩     # 指定 agent（每人跑自己的梦）
 *   node scripts/dream.js --all           # 蒸馏全部未蒸馏流水
 *   node scripts/dream.js --allow-missing # 显式豁免「当日底仓缺失」（否则视为断供告警）
 *
 * 幂等：已封口（distilled_to 非空）的流水自动跳过。
 *
 * 退出码（2026-11-20 修：静默跑空 → 显性告警）：
 *   0  正常（含幂等重跑：当日已全部封口）
 *   2  未指定 agent
 *   3  底仓断供：当日 jsonl 缺失 / 为空 / 0 条可解析（或 --all 时最近 7 天内缺日）
 *   5  蒸馏停摆：当日有流水，但 0 条产出，且没有任何一条曾封口（≠ 幂等重跑）
 * 每次运行都会打印一行 `DREAM_RESULT {json}`（机器可读），异常时另有 `DREAM_ALERT {json}`。
 */

const fs = require('fs');
const path = require('path');
const core = require('../lib/core/memory');
const raw = require('../lib/raw/raw');
const gate = require('../lib/promotion/promotion-gate');

// agent 可配置（--agent 参数或环境变量），默认若兰
function resolveAgent(args) {
  const idx = args.indexOf('--agent');
  if (idx >= 0 && args[idx + 1]) return args[idx + 1];
  const v = process.env.CSB_MEMORY_AGENT;
  if (!v) { console.error('❌ 未指定目标 Agent：请用 --agent <名字> 或环境变量 CSB_MEMORY_AGENT（禁止静默默认）'); process.exit(2); }
  return v;
}

const AGENT = resolveAgent(process.argv.slice(2));
const ALLOW_MISSING = process.argv.includes('--allow-missing');
const TZ_NAME = process.env.CSB_TZ || 'Asia/Shanghai';

/**
 * 本地日期（默认 Asia/Shanghai）
 *
 * 2026-11-20 修：原来用 `new Date().toISOString().slice(0,10)`（UTC）。
 * 容器 TZ=UTC，23:50 跑没事；但主机重启后的补偿运行发生在 04:52（本地），
 * UTC 还是前一天 → 日期算错 → 读到不存在的底仓 → 「0 新增」静默退出。
 * 判据：日期一律按 TZ_NAME 的日历日算，不按 UTC。
 */
function todayLocal(d = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ_NAME }).format(d);
}

/** 底仓供血体检：区分「文件不存在」「文件在但 0 条可解析」「正常」 */
function inspectSupply(dateStr) {
  const dir = raw.getRawDir();
  const file = path.join(dir, `${dateStr}.jsonl`);
  if (!fs.existsSync(dir)) return { status: 'dir_missing', dir, file, lines: 0, bad: 0 };
  if (!fs.existsSync(file)) return { status: 'missing', dir, file, lines: 0, bad: 0 };
  const rawLines = fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim());
  let ok = 0;
  for (const l of rawLines) { try { JSON.parse(l); ok++; } catch (e) { /* 坏行计入 bad */ } }
  const bad = rawLines.length - ok;
  const bytes = fs.statSync(file).size;
  if (ok === 0) return { status: 'empty', dir, file, lines: rawLines.length, bad, bytes };
  return { status: 'ok', dir, file, lines: ok, bad, bytes };
}

function printAlert(kind, payload) {
  console.log(`DREAM_ALERT ${JSON.stringify({ kind, ...payload })}`);
}

/** 断供告警（退出码 3） */
function printSupplyAlert(sup, dateStr) {
  const what = sup.status === 'missing' ? '不存在'
    : sup.status === 'dir_missing' ? '底仓目录不存在'
    : `存在但 0 条可解析（${sup.lines} 行 / ${sup.bad} 行损坏 / ${sup.bytes || 0} 字节）`;
  console.log(`  🚨 断供告警：当日底仓流水 —— ${dateStr}.jsonl ${what}，本次未蒸馏任何流水（≠ 无内容可蒸）`);
  console.log(`     路径：${sup.file}`);
  if (sup.status === 'dir_missing') console.log(`     底仓目录：${sup.dir}`);
  console.log(`     后果：该日 0 条结论新增；当日内容不进结构化记忆，事后也不会自动补蒸`);
  console.log(`     常见原因：sync-daily 未跑 / 主机停机 / 日记源文件缺失 / 日期算错（UTC vs ${TZ_NAME}）`);
  console.log(`     处置：先 node scripts/sync-daily.js ${dateStr} 再重跑本脚本；若该日确实无流水，加 --allow-missing 显式豁免`);
  printAlert(`supply_${sup.status}`, { date: dateStr, path: sup.file, lines: sup.lines, bad: sup.bad, rc: 3 });
  process.exitCode = 3;
}

/** 蒸馏停摆告警（退出码 5）：有料、没产出、且不是幂等重跑 */
function printStallAlert(dateStr, r) {
  console.log(`  🚨 蒸馏停摆告警：${dateStr} 有 ${r.total} 条流水，但 0 条产出（且无一条曾封口）`);
  console.log(`     跳过原因分布：${fmtReasons(r.skipReasons)}`);
  console.log(`     后果：当日内容全部停在 raw（burning → 随时间降权），不进入结构化记忆`);
  console.log(`     判据：total>0 && distilled=0 && already_sealed=0`);
  printAlert('distill_stalled', { date: dateStr, total: r.total, reasons: r.skipReasons, rc: 5 });
  process.exitCode = 5;
}

function fmtReasons(reasons) {
  const entries = Object.entries(reasons || {}).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]);
  if (!entries.length) return '无';
  return entries.map(([k, n]) => `${k}=${n}`).join(' · ');
}

// 值得蒸馏的流水类型
// 2026-11-09（一澜拍板方案 C）：加入 'event'，但 event 有额外门——
//   只有当它带可核实证据（P0-2 gate）且长度 ≥ EVENT_MIN 时才蒸，否则照旧跳过。
//   理由：inferType 关键词表不可能穷尽；分类偏了不该等于「静默丢」。
//   权威名单仍在 lib/sync/type-infer.js，两边必须同源。
const DISTILLABLE = ['decision', 'proposal', 'response', 'milestone', 'lesson', 'event'];
const EVENT_MIN = 40; // event 纳入蒸馏的最小字符数（挡掉「初白路过」这类寒暄）

// 流水类型 → 结论记忆类型
function mapType(rawType) {
  switch (rawType) {
    case 'decision': return 'decision';
    case 'proposal': return 'discovery';
    case 'response': return 'lesson';
    case 'milestone': return 'milestone';
    case 'lesson': return 'lesson';
    default: return 'event';
  }
}

// 蒸馏一条流水 → 返回结论记忆（或跳过原因对象）
// W-26：不再当场 raw.link（那条路每条都要全量扫底仓+重写整天文件），
// 改为把 (流水id → 结论id) 收进 pending，由 dreamDate 末尾一次 linkMany 批量封口。
//
// 2026-11-20：跳过不再返回裸 null，一律带 reason —— 「静默跳过」是没法对账的，
//   跑完必须能回答「这 N 条为什么没蒸」。也顺带兜住 content 缺失的脏行（原实现会抛异常）。
function distill(stream, pending) {
  // 已蒸馏过的跳过（幂等）
  if (stream.distilled_to && stream.distilled_to.length > 0) return { sealed: true };
  const content = typeof stream.content === 'string' ? stream.content : '';
  if (!content) return { skipped: true, reason: 'empty_content' };
  if (!DISTILLABLE.includes(stream.type)) return { skipped: true, reason: 'type_not_distillable' };
  // 太短的不值得蒸馏
  if (content.length < 12) return { skipped: true, reason: 'too_short' };
  // event 额外门（2026-11-09 · 方案 C）：分类靠关键词，偏了不该等于「静默丢」，
  // 但也不该让事件噪声批量入 core。两道都得过：足够长 + 有可核实证据。
  if (stream.type === 'event' && content.length < EVENT_MIN) return { skipped: true, reason: 'event_too_short' };

  // P0-2 晋升门槛：无有效可核实证据 → 拒绝晋升（留在 raw，降权不删除）
  const gateCheck = gate.canPromote(stream, { producer: AGENT });
  if (!gateCheck.can) {
    return { skipped: true, reason: `no_verification_evidence:${gateCheck.reason}` };
  }

  const type = mapType(stream.type);
  const entry = {
    agent: AGENT,
    type,
    content: stream.content, // 结论内容 = 流水原文（规则蒸馏不加工）
    tags: ['dream', `day:${stream.ts.slice(0, 10)}`, stream.session, type].filter(Boolean).slice(0, 5),
    source: 'dream',
    structural_weight: type === 'decision' ? 0.6 : (type === 'milestone' ? 0.6 : 0.0),
    derived_from: stream.id, // 硬字段：结论指回底仓
    verification_evidence: stream.verification_evidence, // P0-2：晋升记录带证据（落档 frontmatter）
  };
  const result = core.add(entry);
  // 底仓封口 + 双向索引：延后批量执行（semantics 等同 raw.link）
  if (pending) pending.push({ id: stream.id, distilledId: result.id });
  else raw.link(stream.id, result.id, { intent: 'dream-distill' });
  return { streamId: stream.id, memId: result.id, type };
}

function dreamDate(dateStr) {
  const streams = raw.query(dateStr);
  let distilled = 0;
  let skipped = 0;
  let gated = 0;
  let alreadySealed = 0;
  const skipReasons = {};
  const gatedIds = [];
  const pending = [];
  // W-26 第二阶段：一天的结论记忆先攒在内存，当天结束一次性追加到档案
  // （旧实现每条 core.add 都要重读重写 2.5MB 档案，实测 142ms/条）
  core.beginBatch();
  try {
  for (const s of streams) {
    const r = distill(s, pending);
    if (r) {
      if (r.sealed) {
        alreadySealed++;
      } else if (r.skipped) {
        skipped++;
        const key = (r.reason || 'unknown').split(':')[0];
        skipReasons[key] = (skipReasons[key] || 0) + 1;
        if (r.reason && r.reason.startsWith('no_verification_evidence')) {
          gated++;
          gatedIds.push(s.id);
        }
      } else {
        distilled++;
      }
    } else {
      skipped++;
      skipReasons.unknown = (skipReasons.unknown || 0) + 1;
    }
  }
  } finally {
    const f = core.endBatch(); // 无论成败都落盘（绝不静默丢缓冲）
    if (f && f.flushed > 0) process.stderr.write(`  💾 档案落盘 ${f.flushed} 条\n`);
  }
  // W-26：单日所有改动一次写盘（一天只重写一次文件），逐条打印在写盘后
  if (pending.length) {
    const res = raw.linkMany(pending, { intent: 'dream-distill' });
    // 逐条明细只在单日模式打（--all 时 886 条全打会把日志淹掉）
    if (!process.argv.includes('--all')) {
      for (const p of pending) console.log(`  🌙 ${p.id} → ${p.distilledId}（已封口）`);
    }
    if (res.missing.length) console.log(`  ⚠️ ${res.missing.length} 条流水未找到（未封口）：${res.missing.slice(0, 3).join(', ')}`);
    if (res.errors.length) console.log(`  ⚠️ ${res.errors.length} 条链路异常：${JSON.stringify(res.errors.slice(0, 3))}`);
  }
  // P0-2：晋升率告警（可验证资产 <80% 带证据 = 流水质量信号）
  if (gated > 0) {
    const rate = distilled / (distilled + gated);
    if (rate < 0.8) {
      console.log(`  ⚠️ P0-2 晋升率 ${(rate * 100).toFixed(0)}%（<80%）：${gated} 条流水无有效可核实证据被拒（留在 raw 不删除）`);
    }
  }
  return { total: streams.length, distilled, skipped, gated, gatedIds, alreadySealed, skipReasons };
}

// 进度行格式化（2026-10-24）：全量 95 天曾 14 分钟零输出，外层 `| tail` 一压就完全看不见进展。
// 单日模式不打（几秒就完）；--all 模式每天一行，stderr 输出（不干扰 stdout 汇总）。
function fmtProgress(i, total, dateStr, r, t0) {
  const elapsed = (Date.now() - t0) / 1000;
  const eta = i > 0 ? (elapsed / i) * (total - i) : 0;
  const pct = ((i / total) * 100).toFixed(0).padStart(3);
  return `[${String(i).padStart(3)}/${total}] ${pct}% ${dateStr} 流水${String(r.total).padStart(3)} → 蒸${String(r.distilled).padStart(3)} 跳过${String(r.skipped).padStart(3)}` +
    `  | 已用${elapsed.toFixed(0)}s 预计剩余${eta.toFixed(0)}s`;
}

function main() {
  const args = process.argv.slice(2);
  console.log(`🌙 做梦：底仓流水 → 蒸馏结论（agent: ${AGENT}）\n`);

  // 日期参数 = 第一个符合 YYYY-MM-DD 格式的参数（避免 --agent 的值被误判）+ 过滤 --agent 后续值
  const dateStr = args.find((a, i) => /^\d{4}-\d{2}-\d{2}$/.test(a) && args[i - 1] !== '--agent') || todayLocal();

  if (args.includes('--all')) {
    // 全部日期
    const dir = raw.getRawDir();
    if (!fs.existsSync(dir)) {
      console.log('❌ 底仓目录不存在：' + dir);
      process.exit(1);
    }
    const dates = fs.readdirSync(dir)
      // 只认 YYYY-MM-DD.jsonl：raw-evolution.jsonl 是哈希链审计日志，不是当日流水，
      // 混进来会被当成「一天」扫一遍（2026-10-24 修，--all 曾多扫一遍审计日志）
      .filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
      .map((f) => f.replace('.jsonl', ''))
      .sort();
    let total = 0, distilled = 0;
    const t0 = Date.now();
    console.log(`📅 待处理 ${dates.length} 天（${dates[0]} ~ ${dates[dates.length - 1]}）\n`);
    for (let i = 0; i < dates.length; i++) {
      const d = dates[i];
      const r = dreamDate(d);
      total += r.total;
      distilled += r.distilled;
      process.stderr.write(fmtProgress(i + 1, dates.length, d, r, t0) + '\n');
    }
    const cost = ((Date.now() - t0) / 1000).toFixed(0);
    console.log(`\n📊 全量做梦完成：${dates.length} 天流水（${total} 条），蒸馏 ${distilled} 条结论，耗时 ${cost}s`);
  } else {
    const r = dreamDate(dateStr);
    console.log(`\n📊 ${dateStr}：流水 ${r.total} 条，蒸馏 ${r.distilled} 条结论，跳过 ${r.skipped} 条`);
  }

  const stats = raw.stats();
  console.log(`📚 底仓现状：共 ${stats.total} 条 · 封口 ${stats.byState.sealed} 条`);
  console.log(`   ${AGENT} 结构化记忆：${core.get(AGENT).length} 条`);
}

main();
