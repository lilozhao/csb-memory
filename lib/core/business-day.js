/**
 * business-day.js — 业务日的**单点定义**
 *
 * 为什么存在（M-05 / MEM-23 · 2026-12-02）：
 *   同一份数据有两种日切口径：raw 分片用 `new Date().toISOString().slice(0,10)`（UTC），
 *   audit 日志用转本地后的日期（Asia/Shanghai），夜间流水线用 `TZ=Asia/Shanghai date +%F`。
 *   后果不是「偶尔错一天」，而是**每天本地 00:00–08:00 这 8 小时必错**，其余时段全绿：
 *   同一断言一天有两个答案，复现难、归因难，测过也不代表对（MEM-23）。
 *
 *   修法不是把某处改成 UTC 或本地，而是**只留一个定义**，所有日切走它。
 *
 * 口径：Asia/Shanghai（UTC+8，1991 年后无夏令时，固定偏移）。
 *   选它不是因为它"正确"，而是因为使用它的人、cron、运维脚本都在这个时区里。
 *
 * 用法：
 *   const { businessDay, businessDayOf } = require('../core/business-day');
 *   businessDay()                 // '2026-12-02'（此刻的业务日）
 *   businessDayOf(isoOrDate)      // 给定时刻属于哪个业务日
 *   businessDayStartIso(d)        // 业务日起点（UTC ISO），用于范围查询
 */

'use strict';

const OFFSET_MINUTES = 8 * 60;          // Asia/Shanghai = UTC+8
const OFFSET_MS = OFFSET_MINUTES * 60000;

/** 允许测试或部署覆盖（格式 ±HH:MM）；默认 +08:00 */
function offsetMs() {
  const env = process.env.CSB_BUSINESS_TZ_OFFSET;
  if (!env) return OFFSET_MS;
  const m = /^([+-])(\d{2}):?(\d{2})$/.exec(String(env).trim());
  if (!m) return OFFSET_MS;
  const sign = m[1] === '-' ? -1 : 1;
  return sign * (Number(m[2]) * 60 + Number(m[3])) * 60000;
}

/**
 * 给定时刻（ISO 字符串 / Date / 毫秒）所属的业务日，格式 YYYY-MM-DD。
 * 非法输入抛错——静默回落到"今天"会让错值看起来像对的。
 */
function businessDayOf(when = Date.now()) {
  let ms;
  if (when instanceof Date) ms = when.getTime();
  else if (typeof when === 'number') ms = when;
  else if (typeof when === 'string') {
    ms = Date.parse(when);
    if (Number.isNaN(ms)) throw new Error(`businessDayOf: 无法解析时间 ${when}`);
  } else {
    throw new Error('businessDayOf: 需要 Date / number / ISO 字符串');
  }
  // cst-ok: 本文件就是口径实现本身，偏移是显式常量（不是进程时区）
  return new Date(ms + offsetMs()).toISOString().slice(0, 10);
}

/** 此刻的业务日 */
function businessDay() {
  return businessDayOf(Date.now());
}

/** 业务日的起点，返回 UTC ISO（用于 [start, end) 范围过滤） */
function businessDayStartIso(day) {
  const d = day || businessDay();
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d);
  if (!m) throw new Error(`businessDayStartIso: 日期格式应为 YYYY-MM-DD，收到 ${d}`);
  const utcMidnight = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return new Date(utcMidnight - offsetMs()).toISOString();
}

/**
 * CST（中国标准时间 UTC+8）的 ISO 时间戳，**带 +08:00 偏移**。
 *
 * 为什么不能直接用 `new Date().toISOString()`（CST-01 · 2026-12-02 一澜定）：
 *   CSB 的落盘时间一律用 CST。`toISOString()` 输出的是 UTC（尾缀 Z），
 *   在本地时间看起来永远差 8 小时；更糟的是有人为了"改成 CST"写成
 *   `new Date(now - now.getTimezoneOffset()*60000).toISOString().replace('Z','+08:00')`——
 *   那行的正确性**取决于进程 TZ**：容器 TZ=Asia/Shanghai 时对，
 *   TZ=UTC 时输出比真实时刻早 8 小时的字符串（标签写着 +08:00）。
 *   同一行代码，两台机器两个答案 —— 这就是要把口径写死成常量偏移的原因。
 *
 * 与 `businessDayOf` 同源：两者都只认 OFFSET_MS，不读进程时区。
 */
function cstIso(when = Date.now()) {
  const ms = when instanceof Date ? when.getTime()
    : typeof when === 'number' ? when
    : Date.parse(when);
  if (Number.isNaN(ms)) throw new Error(`cstIso: 无法解析时间 ${when}`);
  const shifted = new Date(ms + offsetMs()).toISOString().slice(0, -1); // 去掉 Z，留下本地钟面
  return shifted + cstOffsetLabel();
}

/** 此刻的 CST ISO 时间戳 */
function cstNow() { return cstIso(Date.now()); }

/** 文件名用的紧凑时间戳：YYYYMMDD-HHmmss（CST） */
function cstStamp(when = Date.now()) {
  const iso = cstIso(when);
  return iso.slice(0, 10).replace(/-/g, '') + '-' + iso.slice(11, 19).replace(/:/g, '');
}

/** 偏移标签，如 '+08:00'（与 offsetMs 同源，负数/半小时时区也能正确输出） */
function cstOffsetLabel() {
  const ms = offsetMs();
  const sign = ms < 0 ? '-' : '+';
  const abs = Math.abs(ms);
  const hh = String(Math.floor(abs / 3600000)).padStart(2, '0');
  const mm = String(Math.floor((abs % 3600000) / 60000)).padStart(2, '0');
  return `${sign}${hh}:${mm}`;
}

/** 业务日结束（不含），返回 UTC ISO —— 仅用于范围比较，不是落盘格式 */
function businessDayEndIso(day) {
  const start = Date.parse(businessDayStartIso(day));
  return new Date(start + 86400000).toISOString();
}

module.exports = {
  businessDay,
  businessDayOf,
  businessDayStartIso,
  businessDayEndIso,
  cstIso,
  cstNow,
  cstStamp,
  cstOffsetLabel,
  OFFSET_MINUTES,
};
