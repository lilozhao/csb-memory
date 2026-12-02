#!/usr/bin/env node
/**
 * backfill-content-hash.js — 给历史底仓行补 content_hash（M-04 配套）
 *
 * 背景：
 *   2026-12-02 起新写入的行自带 content_hash，verifyRaw() 才能检出「内容被改」。
 *   但存量行没有指纹，于是「没有任何一行可验」——那种状态不能叫通过，
 *   verifyRaw 会报 raw_unhashed。要让校验真正生效，必须给历史行补一次指纹。
 *
 * 为什么单独做成脚本、而不是启动时自动补：
 *   补指纹 = 批量改写最该固若金汤的那个文件。自动做意味着任何一次误启动都
 *   会全量重写底仓；一旦中途有人手改过内容，补指纹会把篡改"洗白"成合法。
 *   所以：默认 **dry-run**，必须显式 --write，且写入前先备份、写入后立即复核。
 *
 * 安全约束：
 *   1) 默认 dry-run，只报告将要改多少行
 *   2) --write 前自动备份到 <raw>/../backup/raw-backfill-<时间>/（保留原文件）
 *   3) 逐文件原子写（atomic.js），不原地追加
 *   4) 已带 content_hash 的行**跳过并不覆盖**（幂等；且不刷新已存在的指纹，
 *      否则会把「已被改过的内容」重新盖章成合法）
 *   5) 写完立刻 verifyRaw()，不过就报错退出（exit 1）
 *
 * 用法：
 *   node scripts/backfill-content-hash.js --dir data/raw            # 预演
 *   node scripts/backfill-content-hash.js --dir data/raw --write    # 真写（自动备份）
 *
 * 退出码：0 成功/无需改动 · 1 写入后复核失败 · 2 参数或环境错误
 */

'use strict';

const fs = require('fs');
const path = require('path');

const atomic = require('../lib/core/atomic');
const rawMod = require('../lib/raw/raw');

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  if (i < 0) return def;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
}

const dir = arg('dir', path.join(__dirname, '..', 'data', 'raw'));
const doWrite = process.argv.includes('--write');

if (typeof dir !== 'string') {
  console.error('用法: node scripts/backfill-content-hash.js --dir <raw 目录> [--write]');
  process.exit(2);
}
if (!fs.existsSync(dir)) {
  console.error(`目录不存在: ${dir}`);
  process.exit(2);
}

rawMod.setRawDir(dir);

const files = fs.readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort();
if (!files.length) {
  console.log(`没有日期分片（${dir}），无需补指纹`);
  process.exit(0);
}

console.log(`📁 ${dir} · ${files.length} 个分片 · 模式：${doWrite ? '写入' : '预演（dry-run）'}\n`);

let willFill = 0;
let already = 0;
let badLines = 0;
const plan = [];   // { file, content, filled }

for (const f of files) {
  const p = path.join(dir, f);
  const text = fs.readFileSync(p, 'utf8');
  const lines = text.split('\n');
  let changed = false;
  const out = lines.map((line) => {
    if (!line) return line;
    let r;
    try { r = JSON.parse(line); } catch { badLines++; return line; }
    if (r.content_hash) { already++; return line; }
    const h = rawMod.contentHashOf(r);
    willFill++;
    changed = true;
    return JSON.stringify({ ...r, content_hash: h });
  });
  plan.push({ file: f, path: p, changed, content: out.join('\n') });
}

console.log(`待补指纹：${willFill} 行`);
console.log(`已有指纹（跳过）：${already} 行`);
console.log(`无法解析（原样保留）：${badLines} 行\n`);

if (!doWrite) {
  console.log('未写入。加 --write 才会改文件（改前会自动备份）。');
  process.exit(0);
}
if (willFill === 0) {
  console.log('没有需要补的行，未改动任何文件。');
  process.exit(0);
}

// 备份
const stamp = require('../lib/core/business-day').cstStamp();   // CST-01：备份目录名用 CST
const backupDir = path.join(dir, '..', 'backup', `raw-backfill-${stamp}`);
fs.mkdirSync(backupDir, { recursive: true });
for (const item of plan) {
  if (item.changed) fs.copyFileSync(item.path, path.join(backupDir, item.file));
}
console.log(`🗂  已备份到 ${backupDir}`);

// 写入
let written = 0;
for (const item of plan) {
  if (!item.changed) continue;
  atomic.atomicWriteFileSync(item.path, item.content);
  written++;
}
console.log(`✍️  已原子写 ${written} 个分片`);

// 立即复核
const v = rawMod.verifyRaw({ allowUnhashed: false });
console.log(`🔍 复核：rows=${v.rows} hashed=${v.hashed} unhashed=${v.unhashed} tampered=${v.tampered.length}`);
if (!v.valid) {
  console.error(`❌ 复核未通过：${v.reason}（备份在 ${backupDir}）`);
  process.exit(1);
}
console.log('✅ 复核通过：全部行已有指纹且内容自洽');
