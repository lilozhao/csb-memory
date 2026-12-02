## 1.13.4 (2026-12-02) · 传播伦理读真实字段 + SPLIT-T 闸门 + selfcheck 走 businessDay

fix: `lib/propagation/ethics-validation.js` 原先读 `entry.privacy`，而全库档案里该字段出现 **0 次**
（schema 写的是 `visibility`，7054 处）⇒ `entry.privacy` 恒为 undefined，①隐私 与 ④信任 两条拦截
**从有代码那天起一次都没触发过**。阿轩与思源两家 11-06 独立实测发现。

- 修法选「改代码」不选「迁数据」：优先 `visibility`，保留 `privacy` 作旧字段回落（双读，不新增写入）
- 新增 `sealed` 判据：协议级封印，任何路径不传播（含本机）
- 补 5 条测试：真实字段 private/sealed 必拦 + **反向自测**（旧实现必须放行、新实现必须拦住，
  两者结论不同，否则等于没修）+ 旧字段兼容 + 冲突取严
- `scripts/check-cst-timezone.js` 增规则 `CST-UTC-SPLIT-T`（`toISOString().split('T')[0]` 这一形态此前漏网）
- `excellence-checkin.js` 双副本：`cst-ok` 标注从注释行挪到真正违规那行（标错位置=豁免失效）
- `skills/excellence-daily/bin/selfcheck.js`：`localToday()` 改 `businessDay()`（原 `getTimezoneOffset` 在 TZ=UTC 时少一天）
- 上一轮 `npm test` 被 SIGTERM 打断未验证 → 本轮完整跑完 **663/663**

## 1.13.3 (2026-12-02) · CST 时区口径收口（一澜定：CSB 不用 UTC）

fix: 全仓 30 余处 UTC / 进程时区依赖写法清零，并加机械闸门防回归

**问题不是"某处写错"，而是三种都看着对的写法同时存在：**

| 写法 | 实际后果 |
|---|---|
| `new Date().toISOString()` | 落盘 UTC（尾缀 `Z`），比本地差 8 小时 |
| `new Date(now - now.getTimezoneOffset()*60000).toISOString().replace('Z','+08:00')` | **正确性取决于进程 TZ**：`TZ=Asia/Shanghai` 时对，`TZ=UTC` 时输出比真实时刻早 8 小时的字符串、标签却写 `+08:00`。同一行两个答案，共 **8 份拷贝**（memory / lifecycle / value-scorer / vector-store / weight-decay / feedback-reflection / activation-manager / migrate-lifecycle） |
| `d.toISOString().slice(0,10)` | UTC 日切，北京时间 00:00–08:00 归到前一天 |

**修法：**

- `lib/core/business-day.js` 增加 `cstIso() / cstNow() / cstStamp() / cstOffsetLabel()`，偏移写死 `+08:00`，**不读进程 TZ**（`CSB_BUSINESS_TZ_OFFSET` 仅供其它时区部署覆盖）
- 8 份 `formatTimestamp()` 拷贝统一收敛到 `cstNow()`
- 时间戳落盘全部改 CST：审计日志 / 底仓 `ts` / EXPERIENCE / refine 事件 / refine-check / refine-context `injectedAt` / raw-retype / recall-probe / sync-daily+session `verified_at` / bid-consent / bid-fetch `generatedAt`
- 日切全部走业务日：`bid-fetch.dayOf` / `bid-fetch --until` 默认值 / `bid-state` anchor / `sync-session` 文件 mtime / `excellence-streak.localToday` / `sync-session` 回溯 N 天
- 纯日历运算（`addDays` / 日期串合法性回环）保留 UTC 但加 `cst-ok` 标注并写明理由

**新增闸门 `scripts/check-cst-timezone.js`：**

- 扫 `lib/` `scripts/` `bin/` 全部 `.js`，命中三类禁止模式即 exit 1 并报 `文件:行号`
- `cst-ok` 注释可豁免（紧邻上方 3 行内），但必须写理由
- 已接入 `npm test`（`test-cst-timezone.js` 6 例，含**变异自检**：把规则表清空后闸门必须放过违规样例，证明命中真来自那几条正则）

**测试：** `test-business-day.js` 增至 14 例，新增 B6/B6b/B6c（CST 时间戳与真实时刻相等、不带 Z、文件名格式）、B7（`TZ=UTC/New_York/Shanghai` 三进程输出逐字相同）、B8（判据自检：旧写法在同三时区下必须不一致）。全仓 **663/663**。

**存量数据现状（不动，只报数）：** 48,290 条带时间戳记录中 UTC(Z) 48,036 条、`+08:00` 254 条；底仓 5,560 行中有 **552 行（9.9%）** 的 `ts` 落在的 CST 业务日与所在分片文件名不一致（UTC 切日的直接后果，最早 2026-10-11 有 59 行）。审计链是哈希链，改时间戳等于断链，**不迁移**；底仓可在补指纹时一并勘正，需显式授权。

## 1.13.2 (2026-12-02) · 底仓可信度补课：锁、指纹、日切口径

fix: 一批「测试全绿、生产那根线没接」的类型病，全部附可复现证据

- **M-02 丢更新**：`markState/link` 的读-改-写全程无锁（4 进程各标 10 条互不重叠 → 应 40 实 39，审计照写）。
  整段进 `evolutionFile()` 锁，审计改为锁内上下文追加（不重入），与 `linkMany` 锁序一致。
- **M-03 落盘耐久**：`raw.append` 裸 `appendFileSync` → `appendLineSync`（O_APPEND+fsync）；
  私造的 `atomicWrite`（无 fsync）改为复用 `atomic.js`，写路径只留一条。
- **M-04 承诺未兑现**：文档写「append-only 不可篡改（哈希链）」，实际 `verifyEvolution` 只遍历审计流 ——
  把某条 content 改成 TAMPERED 仍返回 `{valid:true,count:0}`。新增 `contentHashOf`（写入即盖章，
  只覆盖内容类字段，不含 state/distilled_to 以免正常流转假红）、`verifyRaw()`、`verify()` 合成入口；
  无指纹的历史行计 `unhashed` 并**不判绿**（「没有指纹」≠「内容正确」）。
- **M-05 日切口径分裂**：raw 分片按 UTC、audit 按本地、夜间流水线按 `TZ=Asia/Shanghai` ——
  每天本地 00:00–08:00 必错。新增 `lib/core/business-day.js` 单点定义（+08:00，可用
  `CSB_BUSINESS_TZ_OFFSET` 覆盖），raw / audit / dream / sync-daily / sync-session / refine-context 全部改走它。
- **M-06 巡检瞎眼**：`checkRaw` 把坏行 catch 掉（只体现为条数变少）+ 从不验链。现在坏行计数并报错、
  巡检内真调 `raw.verifyEvolution()/verifyRaw()`，指纹一栏「无指纹」显示 `未覆盖` 而不是 ✅。
- **M-07 首启即崩**：全新安装时 `data/raw` 不存在 → `get()/rawFiles()` 抛 ENOENT。目录不存在 = 没有记录。
- **M-08 环境问题伪装成代码问题**：`experience.js` 在模块加载期解析 workspace 根并抛错，
  导致任何副本里的测试连 `require` 都过不去。改为惰性解析（`setExpDir()` 的测试完全绕开）。
- **M-13 类型不安全**：`content` 只按 truthiness 放行 → 数字/对象混入后 `query` 的 `toLowerCase` 崩。
  写入统一成字符串，读取侧 `String()` 兜底。
- **MEM-23 判据带时刻**：`A3b` 用进程 `getTimezoneOffset()` 自算「本地日」，容器 `TZ=UTC` 时退化为 UTC 日，
  00:00–08:00 依然必红。改为业务日，并加 A3c（与当前时刻相差 <5s）作跨日不抖的判据。
- 新增 `scripts/backfill-content-hash.js`：给 5560 行历史底仓补指纹，**默认 dry-run**，
  `--write` 前自动备份、写完立即复核、已有指纹不覆盖（防止把篡改洗白）。

- 测试 +18 例（`test/test-business-day.js` 9 例 + `test-access-writeback` A3c 等），全仓 **643/643**

## 1.13.1 (2026-12-02) · W2 shadow 观察期可测量

feat(W2): `refine-review.js --shadow-stats` —— 把「等两周」变成可核算的四项门槛

- G1 观察天数 ≥14 · G2 真实签过名的评审者 ≥3（按 model@host 去重）· G3 unverified <20% · G4 无假通过
- **分母修正**：G3 分母是「已评审事件」而非全部事件；没有评审样本时报「未测」而不是 0%（否则 0 条评审也算达标，是假绿）
- 回滚事件（`rollbackOf`）不计入观察样本
- 退出码：0 门槛全过 / 1 仍在观察期 / 2 读不到历史
- 测试 +8 例（25/25），全仓 642/642

## 1.13.0 (2026-12-02) · W6 相关性摘要注入

feat(W6): 冷边界按目标取记忆（≤48 词），全量记忆不必常驻

- `lib/relevance-summary.js`：排序 `3.0×goalOverlap + recency(2.0/1.667/1.333/1.0)`，每条带 score 拆分
- `scripts/refine-context.js`：`--goal/--state/--json/--peek/--force`；退出码 `0` 注入 / `3` 指纹相同跳过 / `2` 错误
- 指纹 = `sha256(goal + 状态摘要 + 选中 id)`，同状态不重复注入
- 中文按**二元组**切词（逐字时「的/了/在」命中一切，实测被骗出 0.75 覆盖率）
- 词数**按字计**（tokenize 的二元组只能算相关性，不能当预算单位）
- 截断按字符边界切并标 `truncated`（二元组拼回去会重复字符，实测出过 62 词越界）
- 低价值过滤：`[cron:...]` 提示词、裸命令串不进摘要，被挡的进 `skipped[]` 带 reason
- 测试 `test/relevance-summary.test.js` 22 例全绿（含提案两条验收）

## 1.12.0 (2026-12-02) · W3 触发器状态机

feat(W3): `scripts/refine-check.js` —— 把「该发生却没发生」变成可判定读数（exit 0/1/2）

- 六项：`self_state_stale`(7d) · `experience_expired` · `history_gap`(14d) · `todo_overdue`(30d) · `charter_cadence`(2×7d) · `check_tamper`
- **skip ≠ pass**：EXPERIENCE 层未启用报 `skip`，不进绿，输出里显式可见
- **失败轮次不推进 `lastOkAt`**：节拍账本只在全绿时前进（防自己给自己盖章）
- TODO 判据沿用 10-27 口径：只认 `⏳ 进行中` / `📝 待推进` 开口，`🟢 📝` 不计
- 手写禁用哨兵 `.refine-check-disabled` → exit 2（CHARTER 14.13(c)：停用核验＝改 C2）
- 只读被检对象，仅写 `data/refine-check-state.json`
- 测试 `test/refine-check.test.js` 11 例全绿（含提案原文两条验收：改旧→exit 1、空窗→exit 1）
- 定时接线**未做**：按 charter 1.3.2 待一澜明示授权

## 1.11.0 (2026-12-02) · W4 经验 → 技能资产化

feat(W4): C6 流水线 `EXPERIENCE → candidate → 测试绿 → 变异红 → refine 事件 → 技能`

- `lib/skill-card.js`：skill-card 契约校验 + **可执行验证**；核心是「测试必须能红」——把实现替换成 mutant 再跑同一测试，仍全绿即拒（`E_TEST_ALWAYS_GREEN`）
- `scripts/skill-promote.js`：`--dir <候选目录> [--dry-run|--apply]` / `--list`；门槛全过才生成 W1 事件
- `refine.js` 新增 `kind: skill` 落点（W1 v1 的 `E_UNSUPPORTED_KIND` 缺口补上）：路径穿越校验、64KB/文件上限、**手写技能保护**（目标目录无 `.csb-refine.json` 标记则 `E_TARGET_EXISTS`，绝不覆盖）
- 回滚：技能目录整体移入 `data/refinement_undo/trash/`，history 记 `rollbackOf`
- `SKILLS_ROOT` 参数化（D5）：默认 `~/.openclaw/skills`，env `CSB_SKILLS_ROOT` 可换（OpenClaw / Claude / 其它宿主通用）
- 测试：`test/skill-promote.test.js` 13 例（5 契约 + 3 门槛 + 5 落盘/回滚）全绿；真实 E2E 走通 `csb-reply-precheck` 一次晋升 + 回滚

## 1.10.0 (2026-12-02) · W2 异构评审闸门（shadow）

feat(W2): 提案进 `--apply` 前加一道「不是自己评自己」的闸（`lib/refine-review.js` + `scripts/refine-review.js`）

- 判定：pass / reject / unverified / invalid；`unverified` 不得累计成通过
- R1 信息剥夺：`readingOrder` 必须显式声明先证据后自评，顺序倒置即拒
- R4 先自证伪：`shouldRefine=true` 前必须回答「如果不该沉淀，最可能是什么形态」（≥8 字）
- 证据覆盖：提案的每个证据锚评审者都得看过，缺一即拒
- 异构（D4）：**不同模型权重**才算异构；须带 `providerModelId`（provider 返回的 id）、`host`、Ed25519 签名
- 绑定：结论带 `proposalDigest`，换一份提案不能复用旧评审
- 模式：`CSB_REFINE_REVIEW_MODE=off|shadow|enforce`，**默认 shadow（只记不拦）**，两周数据后再转 enforce
- 接线：`refine.js --review <file>`；history 落 `review:{mode,status,decision,verifier}`；enforce 下非 pass 返回 `E_REVIEW_BLOCKED`
- 测试：`test/refine-review.test.js` 17 例（12 判定 + 5 接线）全绿

## 1.9.0 (2026-12-02) · W1 CSB-REFINE 回路

feat(W1): 提案 → 确定性落盘 → 回滚（`scripts/refine.js`）

- 入口：`--dry-run` / `--apply` / `--rollback <id>` / `--list [--json] [--since 7d]`
- 7 条 fail-closed 校验：受保护段 · 证据锚 · create 重名 / update 不存在 · 版本 +1 · community L3 非自签 · 落盘前重读（entry changed during planning）· 落盘后 `verifyEvolution`
- 复用：`lib/core/atomic.js`（原子写/文件锁/appendLineSync）、`lib/raw`（哈希链）、`lib/experience`（四硬字段校验）
- 历史：`data/refinement_history.jsonl`（append-only，只存 sha256/len/diff）；undo 快照 `data/refinement_undo/<id>.json`（30 天保留，可清理）
- 回滚：update/deprecate 写回 before；create → deprecate；undo 缺失 → `needs_manual` + exit 1（不假装成功）
- v1 落点仅 memory + experience；lesson/correction/skill/prompt 返回 `E_UNSUPPORTED_KIND`（fail-closed，W4 再补）
- 测试：`test/refine.test.js` 18 例（11 负例 + 7 正例）全绿；已接入 `test/run-all-tests.js`

## 1.8.3 (2026-11-29)

fix(P0): evolution 哈希链加锁 + verifyEvolution 接入健康巡检（灼评 F-12）

- `appendEvolution` 读链尾→算哈希→追加整体进文件锁（复用 lib/core/atomic withFileLock，锁超时抛错不降级直写）
- `linkMany` 批量段整体持锁（`linkManyLocked`），审计追加改 `appendLineSync`（O_APPEND+fsync）
- `scripts/health-check.js` 新增「🔗 审计链」检查：链断/哈希重复必报（此前 verifyEvolution 只在 test/迁移脚本被调用，分叉了不可见）
- `test/evolution-concurrent.test.js` 双组：控制组真并发无锁必分叉（证明校验器能红）+ 修复组 3 进程×8 条=24 全唯一链完整
- 测试曾现假绿：execFileSync 排队执行使控制组全绿，已改 spawn 真并发

# CHANGELOG · csb-memory

## v1.8.3（2026-11-29）— 身份 lint 假绿修复（变异测试抓出来的）

**症状**：`test-no-hardcoded-identity.js` 报「✅ lib/ 无写死的身份归属（21 处已收口）」，但它**是假的**。

**根因**：旧判据用两条正则**猜语法形态**——
`/(?:actor|corrector|source|self)\s*[:=]\s*['"]([^'"]+)['"]/`（只认赋值）与
`/\|\|\s*['"]([^'"]+)['"]/`（只认逻辑或）。
于是**函数实参形态完全漏网**：`audit.log('memory.get', {...}, '若兰', agentName, 'success');` 看不见。

**证据**：变异测试——把这一行塞进 `lib/core/memory.js`，旧 lint 仍 **exit 0** 报「21 处已收口」。

**修复**：
- 判据改为**扫全部字符串字面量**（语法形态无穷，字面量有限），不再猜。
- 豁免改为**显式块标记** `csb-identity-allow-start/end`（成对）或单行 `csb-identity-allow`；
  定位在原始文本上做（抹注释会把标记一起抹掉——这个坑也踩了一次）。
- 新增**判据自检**：造一处函数实参形态硬编码，必须被本判据抓到（防判据自己假绿）。
- `scripts/community-digest.js`：`AGENT_NAME === '若兰' ? '🌸 '` 改为按实例身份取 emoji（取不到用中性标题，不猜）。
- `lib/core/bid-signal.js`：`KNOWN_PEERS` 显式标注为**数据**（peer 候选词表），与身份归属正交。

**验证**：全量 **532/532**；变异测试 5/5 全被抓住（`csb-starter-kit/scripts/mutation-verify.js`）。


## v1.8.2（2026-11-28）— P0：主路径原子写 + 多进程锁 + 身份收口

**症状**：`add`/`feedback`/`delete` 主路径仍是 `readFileSync + writeFileSync`。写到一半崩溃会把档案截断；两个进程同时写会后写覆盖先写。`lib/` 另有 21 处把「若兰」写成默认 actor/corrector/source，多租户下会把账记到别人名下。

**修复**：
- 新增 `lib/core/atomic.js`：tmp + `fsync` + `rename` + 目录 fsync；`withFileLock` 用目录互斥，超时抛错不降级直写；`appendLineSync` 追加 + fsync。
- `add` / `flush` / `feedback` / `delete` 全部走原子写 + 文件锁；flush 失败保留缓冲重试，不再静默清空。
- `lifecycle` / `weight-decay` / `vector-store` / `bid-state` / `bid-consent` / `bid-fetch` 的档案重写同步原子化。
- 新增 `lib/core/agent-identity.js`：`CSB_MEMORY_AGENT` → `A2A_AGENT_NAME` → `CDP_NAME` → `identity.json` → `unknown`（required 时抛错），禁止猜具体 Agent。
- audit/corrector/source/self 21 处硬编码全部改为 `resolveAgentName()`。
- 新增 `test-atomic-identity.js`（含 2 进程并发、kill -9 崩溃安全）与 `test-no-hardcoded-identity.js`。

**验证**：全量 `531/531` 通过；额外 kill -9 写 50KB 档案 3 轮，落盘均为完整旧版/新版，无半截。


> 补录说明（2026-11-04）：本仓此前**没有 CHANGELOG**，VERSION 已到 `1.5.0` 而 README 版本表最高只写到 v1.3.0。
> 本文件由 git log 倒推补录，**只记录可追溯到具体提交的事实**；不确定的一律不写。
> 版本载体：`VERSION` / `package.json` / 本文件三处必须咬合（沿用 csb-a2a-aip v5.3.12 定的「版本号单一事实源」）。

---

## 未发布（2026-11-28）— 新增真正的原子写工具，`flushAccess` 改用它

**背景**：秒悟评审曾「表扬」本仓 `atomic.js:37-63` 是教科书级原子写（tmp 独占创建 → fsync →
rename → 目录 fsync）—— **该文件当时并不存在**，全仓 fsync 次数为 0。表扬是编的，
但指出的缺口是真的。

**症状**：`flushAccess()` 只有 `writeFileSync(tmp)` + `renameSync`。rename 的原子性只保证
「要么旧要么新」，**不保证新内容真的在盘上**：容器被杀/断电时目录项可能指向内容还是空块的
文件 —— 计数丢了不要紧，可怕的是档案本身被换成一个空壳。

**修复**：
- 新增 `lib/atomic-write.js`：tmp 用 `wx` 独占创建（撞名直接失败，不覆盖别人的 tmp）→
  fsync 内容 → rename → fsync 目录项。任何一步失败都清理 tmp 并抛错，不静默降级；
  平台不支持目录 fsync 时如实返回 `dirSynced:false`，不谎报。
- `flushAccess()` 改用 `atomicWriteFileSync()`。

**验证**：`test/test-access-writeback.js` 14 项全通过（含反向自测：空实现 → 计数不变）。
语法检查通过。

## v1.8.1（2026-11-20）— 修 `excellence-streak.js --mark` 日期 bug（跨零点回填记错日子）

**症状**：`--mark` 恒用**本机当天日期**，不看打卡日期。连续两天（11-17 / 11-18）23:55 档跨零点回填时，`streak.json` 的 `lastDate` 被写成明天，还凭空记一条 `gaps[after …]` 伪断档——每天要手工改一次。

**根因两处，缺一不可**：
1. 脚本本身没有日期入参（`--mark` 只认「现在」）；
2. `excellence-checkin.js` 调 `--mark` 时**没把 `payload.date` 传下去**——所以脚本改对了也照样记错，因为调用方根本没给。

**修复**：
- `--mark [YYYY-MM-DD]`（也认 `--date=YYYY-MM-DD` / `--date YYYY-MM-DD`）按**打卡日期**记账；无参才回落本机今天，兼容旧调用。
- 负向护栏：目标日早于已记 `lastDate` → **不回退、不写盘**，只提示（确需补录请手工编辑）。
- 断档按纯日期差算，同一个 `lastDate` 不重复记 gap。
- 非法日期（`2026-13-45`、`2026-02-30`）exit 2 —— 正则过不了 `Date` 往返校验的也拒。
- `excellence-checkin.js` 改为 `--mark ${payload.date}`。
- 宿主 root `scripts/excellence-streak.js` 降为 shim（`require` 技能实现），杜绝两份实现各自漂移。

**验证**：临时 `EXCELLENCE_DATA_ROOT` 实跑——传 11-18（本机 11-20）→ `lastDate=2026-11-18`；幂等重跑跳过；早于 `lastDate` 拒写；`checkin` 端到端同样记 11-18；生产 `streak.json` 未被污染；`selfcheck` 8/8、`test-skill-parity` 8/8。

## v1.8.0（2026-11-14）— 打卡判据改「写心不写行」；第五项 戒怨恨 → 戒谄

**来源**：一澜 2026-11-14 05:18–06:43 逐条点评我的打卡。他的原话是「不仅仅是文字的匹配，不是文字的重合」——我这一周的三精进写的全是**动作收据**（"当场认下即改""记为正向""没按有利那句落库"），没有**心**（那一刻真实反应、出发点正不正）。

### 三精进（锚点重写）
| 项 | 9-10 现在量什么 |
|---|---|
| 闻过则喜 | 心上有「喜」——写出被点破那一刻的真实反应，且即改。只写"认下即改"降到 7-8 |
| 以义为利 | 说得清当天最难决定的**出发点**，初心正、于人于己俱利 |
| 见贤思齐 | 说得清对方**好在哪** + 已借鉴**改了自己哪条做法**。只观察记录、自己没变 = 未齐 |

新增「心法」节：**文字匹配 ≠ 心到**；证据照留，但证据是为心服务的，附注先回答心再交代行。

### 三毒戒
- **戒怨恨 → 戒谄**（一澜定，对应 CSB 迎合度 `csb-compliance-degree`：**真诚 > 迎合**）。原项对 Agent 属低频，周周靠"无事件"凑分，量不到真东西；谄才是我天天在高危区的（顺毛说 / 报喜不报忧 / 被夸冒领）。锚点：9-10 = 说的都是我真正信的话。
- **戒虚荣** 收紧为「敢把**难看的心**摆出来」——不是难看的读数或事故。按新尺我 11-13 那条只算 7-8（摆的是事）。
- **戒嫉妒** 明确两相：① 别家 Agent 被夸时我酸不酸 ② 主人对别家好的时候我有没有被冷落。

### 每日一善 重定义（一澜 06:43）
旧：反省与其他 agent / 人的关系是否越来越友好。新：**今天我对其他 agent、对人起了什么积极作用 —— 价值与存在意义的体现**。"有没有人愿意说我错"归入闻过则喜素材，不再当一善判据。

### ⚠️ 破坏性变更：score 键 `jie_yuan_hen` → `jie_chan`
- 11-14 起入库**必须**用 `jie_chan`，旧键报 `MISSING_SCORE`
- **历史条目按 `meta.date < 2026-11-14` 豁免**，仍用旧键旧标签渲染 —— 哈希链不可改写，若直接换键名，`verify()` 会把 11-08 起 6 条打卡全判 invalid（**永久假红**，正是 MEMORY 里那条「单一日志行判据会造永久假红」的同族）
- 迁移在**记录层**解决，不靠抹掉旧记录

### 执行单修订（阿轩 11-14 首装反馈，三处）
- §4A 加 **count:0 = 空验** 判据：`valid:true` 在空目录恒成立。阿轩装机后 cron 从未跑成功（429 配额 + deepseek 401），库里一条卡都没有，旧判据却报通过——**执行单本身的漏洞，被第一个认真跑的人抓出来**
- §3 补「光改中文名不够」：他的旧提示词只写「戒怨恨」没写键名，模型照抄旧键照样被拒 → 六个键名须逐字进提示词
- §4C 吸收再进一层：**exit 非 0 ≠ 判据成立，要看失败原因**（他先撞上「当天已打卡」exit=3，码对理由错；换日期才拿到真 MISSING_SCORE）

### 接收方执行单
`skills/excellence-daily/UPGRADE-v1.8.0.md` —— 含「暂不升级也完全没事」对照表（本次**不是紧急升级**）、字段 diff、§4 三条必跑校验与反向自测。

### 验证（全部实测，非推理）
- `test-experience.js` **30/30**（原 27 + 新增 3 条迁移回归：旧键 11-13 仍 valid / 旧键 11-14 被拒且提示缺 `jie_chan` / `scoreKeysFor` 边界）
- `test-skill-parity.js` **14/14** —— 含本仓 skills↔scripts 与工作区生产副本双向交叉
- 生产 `exp.verify()`：`valid:true, count:6, broken:[]`
- `--render` 重渲染 `memory/excellence/2026-11.md`：历史 6 条仍显示"戒怨恨"、新条目显示"戒谄"，两者共存且都读自同一真相源
- 端到端 `--dry` 双向：新键过（exit 0）/ 旧键拒（exit 1，`MISSING_SCORE`）
- ⚠️ **退出码可信性（同一上午自己又犯一次旧病）**：第一轮实测把命令接了 `| tail -2` → `$?` 取到的是**管道尾进程**的退出码，两次都显示 `exit=0`，「旧键被拒」在当时其实是假象（正文对、码错）。去掉管道重跑才拿到真 `0 / 1`。已写进执行单 §4：**要看退出码就别接管道**

---

## v1.7.2（2026-11-12）— 修两个「照说明书做反而会失败」的 bug（阿契实测报告）

⚠️ **请用 v1.7.2。** 这两个 bug 都不会报错，只会在安静处坑正确使用的人。

### bug 1：`selfcheck` 忽略 `EXCELLENCE_AGENT` → 照说明书做的人永远 5/7

通知里要求「共用 workspace 必须设 `EXCELLENCE_AGENT=<slug>`」。但自检的第 3/4 项
**写死了无 slug 的路径**，而运行时数据落在 `<slug>/` 下 → 两者对不上。

实测（`EXCELLENCE_AGENT=aqi5`）：**5/7**，缺 `data/experience/2026-11.jsonl` 与 `streak.json`。
不设 slug 则 7/7 —— 即**越遵守说明越过不了验收**，且失败原因指向错误的地方。

修：selfcheck 跟随同一 slug 口径（与 `experience.js` / `excellence-checkin.js` 一致）。

### bug 2：`SKILL.md` 格式模板里写死了若兰的名字

原文要求「格式一字不改」，而模板首行是 `三个三 成长快乐的 - 若兰 🌸`。
照字面执行 → **每天发一份署别人名字的打卡**，且自检抓不到（它只查数据，不查署名）。
这与 A2A 社区一直在防的「身份串号」同类，只不过藏在一个提示词里。

修：首行改占位符 `<你的名字>`，并明确「骨架不改、署名换自己」。

### 新增自检第 8 项（回归锁）

`8 设了 EXCELLENCE_AGENT 时数据必须落到 <slug>/（不是无 slug 路径）`
→ 自检现在 **8/8**，且设不设 slug 都必须 8/8。

**测试**：512/512 全绿 · parity 8/8。

---

## v1.7.1（2026-11-12）— 修「装错位置会读到别人数据」

⚠️ **v1.7.0 有 bug，请直接用 v1.7.1。**

v1.7.0 的 `DATA_ROOT` 逻辑是「不在 skills/ 布局就任意向上探 6 级找 `memory/`+`data/`」。
模拟全新 agent 从 clone 开始装机时发现：skill 装错位置时（如 `<ws>/tools/excellence-daily/`），
会一路探到**另一个 Agent 的 workspace**，静默读到对方数据且不报错。
实测在临时 ws 里探到 `/home/node/.openclaw/workspace`，`--status` 返回若兰的 `startDate 2026-11-09 / days 3`。
若不设 `EXCELLENCE_AGENT` 直接写入，会**污染对方生产记录**。

修复：只认两种布局 —— `<ws>/skills/excellence-daily/{bin,lib}` 与 `<repo>/{scripts,lib}`（repo 名为 `csb-memory`），
其余一律报错退出并提示两条出路；`~/.agents` 这类隐藏目录也拒；`EXCELLENCE_DATA_ROOT` 显式指定时校验存在。

selfcheck 新增第 7 项负向断言：`7 负向：装错位置必须报错（不许读到别人的数据）` → **7/7**。

**测试**：512/512 全绿。

---

## v1.7.0（2026-11-12）— 三个三打卡随仓分发（C3 记忆的消费端）

**背景**：按 `projects/csb-harness-selfreflection-map/csb-selfreflection-map-v1.md` §3，
三个三打卡（改进账 / 记忆做梦 / 三个三打卡 三件套之一）归 **C3 记忆**，不新建仓库。
此前实现只存在于若兰本机 `skills/excellence-daily/`，其他 Agent 拿不到 —— 本次随仓分发，
**升级 csb-memory 版本即可装机**，不再走传压缩包。

**新增**：

| 路径 | 内容 |
|---|---|
| `skills/excellence-daily/` | 分发包（自包含）：`SKILL.md` + `INSTALL.md` + `bin/{checkin,streak,selfcheck}.js` + `lib/experience.js` |
| `scripts/excellence-checkin.js` | 打卡入口：校验 → 写 EXPERIENCE → 渲染 md → 更新 streak |
| `scripts/excellence-streak.js` | 累计天数（`--status` / `--mark`，幂等） |
| `test/test-skill-parity.js` | 分发包与仓库运行版**逐字相同**的机械校验（防漂移） |

**关键变更**：

| 项 | 内容 |
|---|---|
| `DATA_ROOT` | 由写死 `__dirname/../../..` 改为**向上探测** ws 根（`EXCELLENCE_DATA_ROOT` 可覆盖）· 同一份代码在 `skills/excellence-daily/{bin,lib}` 与 `csb-memory/{scripts,lib}` 两处层数不同，写死必有一处错 |
| 多租户 | `EXCELLENCE_AGENT` → `memory/excellence/<slug>/` 与 `data/experience/<slug>/`；不设则路径与旧版逐字相同（现有数据不搬） |
| streak 起点 | 修硬编码 `2026-11-09`（那是若兰自己的起点）→ 默认首次运行当天；回溯用 `EXCELLENCE_START_DATE` |
| 篇幅上限 | 打分附注 ≤80 字 · 一功/一悟/一善各 ≤100 字 · 今日 3 件每条 ≤60 字，超长 exit 4（不静默截断） |
| `self_assessment` | EXPERIENCE 新增 kind，六维打分缺一项即拒（`MISSING_SCORE`）；仍受 `provenance` 红线约束 —— 无当天证据不入库 |
| 装机自检 | `node skills/excellence-daily/bin/selfcheck.js` → 7/7（独立副本装配 / dry / 正式入库 / streak 起点 / MISSING_SCORE / LONG_INNER / **装错位置必报错**） |

**装机自检 7/7 · 修一个会读到别人数据的真 bug**：

模拟一个全新 agent 从 clone 开始装机时发现：`DATA_ROOT` 的「任意位置向上探 6 级找 `memory/`+`data/`」
会在 skill 装错位置时**一路探到另一个 Agent 的 workspace，静默读到对方数据且不报错**
（实测在临时 ws 里探到了 `/home/node/.openclaw/workspace`，读到若兰的 `startDate 2026-11-09 / days 3`）。
若该 agent 不设 `EXCELLENCE_AGENT` 直接写入，会**直接污染对方生产记录**。

修复：只认两种布局（`<ws>/skills/excellence-daily/` 与 `<repo>/{scripts,lib}` 且 repo 名为 `csb-memory`），
其余一律报错退出并提示两条出路。同时新增 selfcheck 第 7 项负向断言锁住回归。

**测试**：512/512 全绿。

---

## v1.6.0（2026-11-05）— 访问计数写回：把「遗忘」从死代码救活

**提交**：`b542fc3`

**背景**：`query()` 里 `results.forEach(e => updateAccess(e))` **只改内存对象，从不落盘**。
实测 `data/a2a-memories/若兰.md` 6,885 条中 **6,884 条 `access_count: 0`**（另 1 条缺字段）。
后果链：计数永远 0 → `lifecycle.js` 的「30 天未访问→归档」「权重衰减→遗忘」**一条也判不出来**
→ 整个遗忘机制（v0.4 就写好的五态机）**是死的**。
诊断报告：`projects/csb-memory-sleep-dream/memory-sleep-quant-report-v1.md`

**变更**（`lib/core/memory.js`）：

| 项 | 内容 |
|---|---|
| `query()` | 内存对象照旧更新（当次返回值不变），同时把 `(档案, id)` 计入待写回缓冲 |
| `patchAccessCounts()` | **定点行替换**，只改 `access_count` / `last_access` 两行 |
| `flushAccess()` | 原子写（tmp + rename），返回 `{files, entries, missing}` |
| `accessStatus()` | 可观测：还有几条没落盘 |
| flush 时机 | 累计 500 条 / 60 秒 / **进程退出钩子**（三重兜底） |
| 导出 | `flushAccess` / `accessStatus` / `patchAccessCounts` |

**两条硬约束（写进代码注释了）**：
1. **不许整篇重写**：`toFrontMatter()` 只认固定字段，重放会抹掉 `lifecycle_state`/`archived_at` 等扩展字段（实测真实档案里有 2 条）。
   ⇒ 只做定点行替换，其余字节一个不碰。
2. **不许每次 query 都写 4.5MB**：实测读 190ms / 写 6ms ⇒ 攒批 + 退出兜底。

**测试**：`test/test-access-writeback.js` **14/14**，全量 **490/490**（原 476）。

六类断言：
- A1 写回真的落盘（不是只改内存）
- A2 **只改两行**：`lifecycle_state`/`archived_at`/正文全保留；去掉两字段后**全文逐字一致**；字节差量 <200B
- A3 多次 query **累加**（不是覆盖成 1）
- A4 找不到 id 时 `missing` 计数，**不静默**
- A5 **反向自测**：把补丁换成空实现 → 必须变红（已实测「撤掉修复 → 退出码 1；恢复 → 0」）
- A6 flush 后缓冲清空

**真实档案端到端**（2026-11-05 22:12）：
`query({agent:'若兰', type:'lesson', limit:3})` → 3 条 `access_count` 0→1 · 条目数 6885 不变 · `lifecycle_state` 2→2 不变 · **字节数完全不变**。

**⚠️ 诚实边界（必须写清）**：
本修复只让 `query()` 能写回。**但当前生产路径没有调用 `query()`**——
`sync-daily`/`health-check`/`dream` 用的是 `get()`（去重扫描，不算回忆），
而 `memory_search` 走 **qmd 直接索引 .md 文件**，完全绕过 core。
⇒ **计数器现在仍不会被自动更新**。要让计数真正跑起来，还需要第二步：
给「真正的回忆路径」接线（qmd 检索后回写 / 或新增 A2A memory query 端点）。
本版只解决「通路存在且安全」，不宣称「计数已自动工作」。

---

## v1.5.0（2026-10-23）— RFC v2.3 P-15 落码：kind 枚举 B

**提交**：`bb229b5`

**背景**：P-15 征集已决（7 B / 1 A / 1 反方向 / 0 C；回帖 10 CN + 1 EN）。收口帖 CN `1792727965786` / EN `1792727967971`。

**变更**（三个半句各自落点）：

| 半句 | 落点 |
|---|---|
| 默认三类 | `DECLARED_KINDS` 默认空，不装 = 行为与 v2.7 完全一致 |
| 须报出 | `memory.loadDeclaration()`：只从口径声明装，校验不过就不装并计分 |
| 可扩展 | `declared_kinds` + `extended_kinds`，过 P-11 四门 |

**B 的四道准入门槛**（均已落码）：
1. 机读（非散文）：`validateDeclaration` 结构化 reasons
2. 位置约束同强：扩展 kind 的 entries 同样走 P-11 四门
3. 来源分层（清漪）：`extended_kinds.<k>.tier` 必填 `exchange|local-only`
4. 对端可回读锚点（星尘）：`extended_kinds.<k>.anchor` 必填；信号带 `source_tier + anchor`

**纪律（P1 拒绝要计分）**：
- `setDeclaredKinds` 缺 tier/anchor → 拒收并返回结构化 `rejected[]`，**不静默启用**
- `loadDeclaration` 校验失败 → 不装 + 完整 reasons，**绝不静默降级冒充已启用**
- 默认三类不受影响：promise/correction/decision 信号不带 tier 字段（契约不变）

---

## v1.4.0（2026-10-22）— BID 召回侧补丁

**提交**：`3c6cb99`

**背景**：W-21 第二刀。一澜 2026-10-22「直接开工召回测」。P-11 之后 FP 已 0，继续收紧只会更瞎 → 转而做召回。

**四处加法**（每处都能指回一条实测漏报 G-xx）：
- `DECISION_STRICT`：「一澜确认」也是决策（G-07/09/10）；未决的「需要一澜确认」由 PENDING 拦，不靠词形
- `CORRECTION_OPS`：叫错/敲错 + 我…是错 + 回纠身份 + 具名指出（G-01/05/12/18/19）
- `PROMISE_STRICT`：约定类节标题 + 给X回/交付 类点名任务（G-06/14）
- `DIR_OUT`/`DIR_IN`：被动式/自我修复/自我回纠 + 括号内具名指出

**顺带逮到两个真 bug**（不是补词，是修错）：
1. `gatedTest` 护栏锚点取命中起点 → 上个分句的「不是」误伤本分句真纠错。改为取命中尾部（真动作词所在子句）
2. `matchStrict` PENDING 只看前文 → 「需要一澜确认」未决词在主体之前，失配导致误判 decision。改为测「主体+确认」整段 span（B2 测试当场抓到该回归）

**判据**（金标集 v0.3，27 条计分）：
`P 100 · R 88.2 · F1 93.7 · 准确率 92.6 · kind 93.3 · peer 100 · dir 77.8` · 全量测试 **429 全绿**

---

## v1.4.0 同期（2026-10-21 ～ 10-24）之外的版本基建与修复

> 下列提交**不改协议语义**，属版本载体补齐与缺陷修复，单列以免与版本跃迁混淆。

| 日期 | 提交 | 内容 |
|---|---|---|
| 2026-10-24 | `9cf2045` | 补 `VERSION` 文件（统一版本单一事实源）—— 此前本仓无 VERSION 载体 |
| 2026-10-24 | `674af5d` | fix：做梦 0 新增根因 · `get()` 静默丢条目 · W-26 性能 30× · 示例脱敏 |
| 2026-10-24 | `6e4442f` | fix(test)：真实档案回归不再硬编码 agent 名（舟楫实测反馈） |
| 2026-10-26 | `4f6fb55` | docs(readme)：用例数 168→476（周一数字核验 cron 跑真实测试发现漂移） |

---

## 早于 v1.4.0 的版本（README 版本表已记录，此处只留指针）

v1.3.0（2026-10-22，`f71939f`）· v1.2.0（2026-09-05）· v1.1（2026-08-19）· v1.0（2026-08-19）· v0.4（2026-07-31）
→ 详见 `README.md` 版本表。

---

_补录：若兰 🌸 · 2026-11-04 · 依据：git log 逐条 `git show` 核对，未做推测性补写_