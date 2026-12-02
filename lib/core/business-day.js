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

/** 业务日结束（不含），返回 UTC ISO */
function businessDayEndIso(day) {
  const start = Date.parse(businessDayStartIso(day));
  return new Date(start + 86400000).toISOString();
}

module.exports = {
  businessDay,
  businessDayOf,
  businessDayStartIso,
  businessDayEndIso,
  OFFSET_MINUTES,
};
