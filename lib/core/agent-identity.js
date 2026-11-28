#!/usr/bin/env node
/**
 * agent-identity.js — 记忆系统的身份单一源
 *
 * 背景（2026-11-28）：
 *   lib/ 里 21 处把「若兰」写成默认 actor/corrector/source。
 *   多租户下会把审计、纠错、来源全部记到若兰名下；换实例又全部记错。
 *   身份必须从环境/identity.json 取，取不到就诚实写 unknown，不能猜。
 *
 * 解析顺序（先到先得）：
 *   1. CSB_MEMORY_AGENT
 *   2. A2A_AGENT_NAME
 *   3. CDP_NAME（历史兼容）
 *   4. CSB_IDENTITY_PATH / A2A_IDENTITY_PATH 指向的 identity.json 的 name
 *   5. 常见兄弟路径的 identity.json（只读尝试）
 *   6. required=true → 抛错；否则 'unknown'
 */

'use strict';

const fs = require('fs');
const path = require('path');

let _warned = false;

function _clean(v) {
  const s = String(v == null ? '' : v).trim();
  return s || null;
}

function _fromEnv(env) {
  return _clean(env.CSB_MEMORY_AGENT)
    || _clean(env.A2A_AGENT_NAME)
    || _clean(env.CDP_NAME);
}

function _candidateIdentityPaths(env) {
  const explicit = _clean(env.CSB_IDENTITY_PATH) || _clean(env.A2A_IDENTITY_PATH);
  if (explicit) return [explicit];
  const root = path.join(__dirname, '..', '..');
  return [
    path.join(root, 'identity.json'),
    path.join(root, '..', 'identity.json'),
    path.join(root, 'data', 'identity.json'),
    path.join(root, 'instances', 'ruozhuo', 'identity.json'),
  ];
}

function _fromIdentityFile(env) {
  for (const p of _candidateIdentityPaths(env)) {
    try {
      const j = JSON.parse(fs.readFileSync(p, 'utf8'));
      const name = _clean(j && (j.name || j.agentName));
      if (name) return name;
    } catch { /* 下一个 */ }
  }
  return null;
}

/**
 * @param {{env?:object, required?:boolean}} [opts]
 * @returns {string} agent 名；取不到时 'unknown'（required=true 则抛错）
 */
function resolveAgentName(opts = {}) {
  const env = opts.env || process.env;
  const name = _fromEnv(env) || _fromIdentityFile(env);
  if (name) return name;
  if (opts.required) {
    throw new Error('无法确定本实例身份：请设置 CSB_MEMORY_AGENT / A2A_AGENT_NAME，或提供 identity.json');
  }
  if (!_warned) {
    _warned = true;
    console.warn('[identity] ⚠️ 未找到实例身份，审计/纠错将记为 unknown（禁止猜成某个具体 Agent）');
  }
  return 'unknown';
}

module.exports = { resolveAgentName };
