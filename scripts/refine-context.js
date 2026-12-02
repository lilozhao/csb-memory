#!/usr/bin/env node
'use strict';
/**
 * scripts/refine-context.js —— W6 冷边界摘要注入
 *
 * 用途：会话开始 / 恢复 / 压缩头时，按「当前目标」从记忆里取一小段（≤48 词），
 *       而不是把全量记忆常驻。带状态指纹，同一状态不重复注入。
 *
 * 用法：
 *   node scripts/refine-context.js --goal "把 W6 相关性摘要做完"
 *   node scripts/refine-context.js --goal "..." --state data/raw/2026-12-02.jsonl --json
 *   node scripts/refine-context.js --goal "..." --force      # 忽略指纹强制重出
 *   node scripts/refine-context.js --peek                    # 只看会注入什么，不更新指纹
 *
 * 退出码：
 *   0 有摘要可注入（或 --peek 正常）
 *   3 指纹相同，跳过注入（这是正常的「安静」，不是错误）
 *   2 参数/读取错误
 *
 * 输出约定：默认把要注入的文本打到 stdout（供上层包进 prompt）；
 *   --json 输出 {status, text, words, truncated, fp, picked}
 *   status ∈ injected | skipped | would_inject
 *
 * 维护：若兰 · 2026-12-02（W6）
 */

const fs = require('fs');
const { businessDay } = require('../lib/core/business-day');
const path = require('path');

const lib = require('../lib/relevance-summary');

const ROOT = path.join(__dirname, '..');
const DATA = process.env.CSB_REFINE_DATA || path.join(ROOT, 'data');
const STATE_FILE = process.env.CSB_CONTEXT_STATE || path.join(DATA, 'context-inject-state.json');

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  if (i < 0) return def;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
}
const has = (n) => process.argv.includes('--' + n);

function readJsonl(p) {
  if (!fs.existsSync(p)) return null;
  return fs.readFileSync(p, 'utf8').split('\n').filter((l) => l.trim()).map((l) => {
    try { return JSON.parse(l); } catch { return { id: `bad_${Math.random().toString(36).slice(2, 8)}`, content: l.slice(0, 200) }; }
  });
}

/** 默认取今日 raw；不存在则退化到最近一个存在的日期文件 */
function defaultStateFile() {
  const dir = process.env.CSB_REFINE_RAW_DIR || path.join(DATA, 'raw');
  if (!fs.existsSync(dir)) return null;
  const today = businessDay();
  const todayFile = path.join(dir, `${today}.jsonl`);
  if (fs.existsSync(todayFile)) return todayFile;
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort();
  return files.length ? path.join(dir, files[files.length - 1]) : null;
}

function readState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { return null; }
}

function writeState(obj) {
  try {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(obj, null, 2) + '\n');
    return true;
  } catch { return false; }
}

function main() {
  const json = has('json');
  const peek = has('peek');
  const force = has('force');
  const goal = arg('goal', '');
  const maxWords = Number(arg('max-words', lib.MAX_WORDS));

  if (!goal || goal === true) {
    console.error('缺少 --goal "<当前目标>"');
    return 2;
  }

  const statePath = arg('state') && arg('state') !== true ? arg('state') : defaultStateFile();
  if (!statePath) {
    console.error('找不到记忆状态文件（data/raw/*.jsonl 为空）');
    return 2;
  }
  const entries = readJsonl(statePath);
  if (entries === null) {
    console.error(`读不到状态文件：${statePath}`);
    return 2;
  }

  const summary = lib.buildSummary(entries, { goal, maxWords });
  const prev = readState();
  const same = !force && prev && prev.fp === summary.fp;

  const status = peek ? 'would_inject' : same ? 'skipped' : 'injected';

  if (!peek && !same) {
    writeState({
      fp: summary.fp,
      goal,
      stateFile: statePath,
      injectedAt: new Date().toISOString(),
      words: summary.words,
      pickedIds: summary.picked.map((p) => p.id),
    });
  }

  if (json) {
    console.log(JSON.stringify({
      status,
      reason: same ? '同 goal + 同状态 + 同选中项 → 重复注入无信息增量' : undefined,
      text: summary.text,
      words: summary.words,
      maxWords: summary.maxWords,
      truncated: summary.truncated,
      fp: summary.fp,
      stateFile: statePath,
      picked: summary.picked,
    }, null, 2));
    return status === 'skipped' ? 3 : 0;
  }

  if (status === 'skipped') {
    console.error('（指纹相同，跳过注入）');
    return 3;
  }
  if (status === 'would_inject') {
    console.error(`（peek：将注入 ${summary.words}/${summary.maxWords} 词，未更新指纹）`);
  }
  console.log(summary.text);
  return 0;
}

try { process.exit(main()); }
catch (e) { console.error(`refine-context 内部错误: ${e.message}`); process.exit(2); }
