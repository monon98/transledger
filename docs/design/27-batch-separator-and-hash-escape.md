# 27 批合并分隔符（####）与 \# 发送适配调研（Round 6 · t3）

基线：`a9b9c4a` + 本文探针（2026-12-12 实测）。结论先行，供下游实现任务直接采用：

1. **批合并分隔符改用独占一行的 `####`**（`\n####\n` 连接、按行切分），替代现行纯 `\n` 连接+按行数校验。Bing 翻译节点下现行方案必然失败（回包无换行→逐条回退），`####` 在 gtx 与 Bing 上均原样存活、计数可靠。
2. **`\#` 不可直传翻译节点**：三家探针里 `\#` 均被吞（gtx 日文丢弃、英文只剩裸 `#` 污染；Bing 全丢）。发送适配：入站把字面 `\#` 转真实换行 `\n` 再发；收方仅当原条目含 `\#` 时把结果中的 `\n` 转回 `\#`。符号占位符（`␊`、`⟦NL⟧`）两家均丢弃，不可用。
3. **google-free 响应 schema 现行必然解析失败**（实测段元素含 number 与数组，违反 `z.union([z.string(), z.null()])`），与现网 DB `last_failure_type='invalid_result'` 互证；下游修 schema 时放宽内层元素类型即可（提取只用 seg[0]）。
4. 含 `####` 字面量的条目**禁止参与批合并**（同批逐条兜底）；切分后段数 ≠ 条目数时保留现行逐条回退。
5. google-internal 探针全空（直连环境），不可作为验证依据，见 §5。

## 1. 现状（a9b9c4a 代码）

### 1.1 批合并现状

[src/application/translation/run-translation.ts:154](../../src/application/translation/run-translation.ts)：
`combinedText = batch.map(b => b.text).join('\n')`；Bing/gtx 等 `node.batch=1` 翻译节点在
[run-translation.ts:180](../../src/application/translation/run-translation.ts) 一次发送整批，
[run-translation.ts:181](../../src/application/translation/run-translation.ts) 以 `split('\n')` 按行切，
段数与条目数不一致时在 [run-translation.ts:185](../../src/application/translation/run-translation.ts)
打 warn 并逐条重发（188 行）。非 batch 翻译节点在 201–206 行本就逐条发送。

批的构成在 `claimBatch`（[run-translation.ts:347](../../src/application/translation/run-translation.ts)）：
按 queue pending 顺序、字符预算 `maxChars*0.8`（129 行 `TARGET_RATIO`，380 行）、条数硬上限 **20**（391 行；
本轮目标改为默认 cap 30，由下游实现任务改）。现网 DB 启用且 batch=1 的翻译节点：`google-free`
（max_chars=2500）、`bing`（5000）、`google-internal`（4000）。

### 1.2 \# 现状

[src/application/format/rvpacker-txt.ts:10](../../src/application/format/rvpacker-txt.ts) 约定：`\#` 是 rvpacker
行内的字面换行转义标记，存储层不转真实换行；渲染时译文真实换行写回 `\#`（101–121 行的
`sanitizeTargetForLine`/render）。即词条 `source` 天然可能含字面 `\#`，任务（JSON/TXT 其他格式）则可能含真实 `\n`。
现行发送路径（154/180/188/202 行）对两者不做任何转换，`\#` 原样进 MT 请求——这正是要修的点。
现网 ledger 中 source 含 `\#` 的行数为 0（只读统计），但 rvpacker 导入文件必然产生此类条目，不能以现网分布豁免。

## 2. 探针方法

2026-12-12，直连（无代理）等价复刻各适配器请求（gtx URL 与 google-node.ts:24 相同；Bing 先抓 cn.bing.com/translator
配置再 ttranslatev3，与 bing-node.ts 相同；google-internal payload 与 google-internal-node.ts:29 相同），
`sl=auto, tl=zh-CN`，请求间隔约 0.6s，共约 25 次请求，无 429。样本为日→中、英文→中短句（游戏文本风格）。
探针脚本为临时文件（`tmp_probe_http*.py`，不提交），原始 IN/OUT 见 §3 表格摘录；下游复验可按本文样本重跑。

## 3. 实测结果

### 3.1 \# 存活（单条发送，原文含字面 `\#`）

| 翻译节点 | 输入 | 输出 | 结论 |
| --- | --- | --- | --- |
| gtx（日） | `勇者は扉を開けて、\#中へ入っていく。` | `英雄打开门走了进去。` | `\#` 全丢 |
| gtx（英） | `The hero opens the door\#and steps inside.` | `英雄打开门#并走了进去。` | 反斜杠丢、裸 `#` 残留→污染 |
| Bing（日） | 同上（日） | `勇者开门，走了进去。` | 全丢 |
| Bing（英） | 同上（英） | `英雄打开门并走了进去。` | 全丢 |

真实换行作对照（gtx 日）：输入内嵌 `\n` → 输出保留 `\n`（`英雄打开门，\n进去吧。`）；Bing 则合并丢失（见 §3.3）。

### 3.2 #### 存活（3 条批合并）

| 翻译节点 | 连接方式 | 输出要点 | 段切分 |
| --- | --- | --- | --- |
| gtx | `\n`（现行） | 3 行完整保留 | 以 `\n` 切＝3 ✔ |
| gtx | `\n####\n` | `####` 独占两行原样保留，计数 2 | 按 `####` 行切＝3 ✔ |
| gtx | 内联 `####`（无空格） | 计数 2，但回包在 `####` 两侧插入空格 | 可切但需容忍空格 |
| gtx | 内联 ` #### `（两侧空格） | 中间段英文未译（`The villagers saw him off.`） | **禁用此形态** |
| Bing | `\n`（现行） | 三句粘成一段，换行=0 | 切分=1 ≠3 → 必然逐条回退 ✘ |
| Bing | `\n####\n` | `####` 独占两行原样保留，计数 2 | 切分=3 ✔ |

结论：独占一行 `####` 是两家共同的可靠形态；内联形态 gtx 会插空格、且两侧空格形态触发漏译，均不采用。

### 3.3 压力与边界（gtx）

- 12 条无句末标点短句：`\n` 连接 12/12 行界保留；`\n####\n` 连接 11/11 分隔保留。gtx 下两方案均可，但 Bing 已证明 `\n` 方案具翻译节点依赖性。
- 条目内真实换行 + `\n####\n` 批连：内嵌换行与批界并存无混淆（按 `####` 行切分后内嵌 `\n` 仍在段内）。
- 英文 3 条批 `/\n####\n/`：完美存活。
- **假边界**：条目自身含独占一行的 `####`（`番号は\n####\nです…`）→ 回包原样保留该假界，切分多出一段 → 必须靠段数校验触发逐条回退。另条目内联含 `####`（`部屋番号は####号室です`）时 gtx 输出 `房间号是####。`，`####` 后的 `号室です` 被吞——**含 `####` 的条目连内联形态都不可进批**（§4 预检）。

### 3.4 \# 发送适配的候选验证

| 发送形态 | gtx | Bing |
| --- | --- | --- |
| 字面 `\#` | 丢 / 残裸 `#` | 全丢 |
| 真实 `\n` | ✔ 保留 | 合并丢失（退化为无换行连续文本，不污染） |
| `␊`（U+240A） | 全丢 | 全丢 |
| `⟦NL⟧` | 全丢 | 全丢 |

真实 `\n` 是唯一在任一翻译节点存活的形态，故定为发送适配（§4）：Bing 下至多损失行界信息（源码侧 `\#` 仅是排版换行，文本不丢），
远优于字面保留时英文残留裸 `#` 的污染。

## 4. 给下游实现任务的规格

### 4.1 发送侧（run-translation.ts，processOne 内，批发与逐条路径共用）

在取到条目文本后、拼批/单发前统一做一次发送预处理（建议落在 `claimBatch` 或 `processOne` 入口，不要放进各翻译节点适配器——适配器无「原条目是否含 \#」的上下文，收方还原需要它）：

```
sendText(entry) = entry.text.replace(/\\#/g, '\n')   // 字面 \# → 真实换行
hasHashEscape(entry) = /\\#/.test(entry.text)        // 记住需要还原的 idx 集
```

### 4.2 批准合并与切分

```
combined = batch.map(sendText).join('\n####\n')
parts = result.split(/\r?\n####\r?\n/)                // 只按独占行 #### 切; 段不做 trim(保持现行 181-183 行为)
parts.length === batch.length ? 采纳 : 逐条回退(现行 187-191)
```

预检（拼批前）：批内任一条目 `text.includes('####')` → 整批改走逐条路径（不拼 `####`），因为：
(a) 独占行形态会造假边界致段数错位；(b) 内联形态在 gtx 会吞 `####` 之后的内容（§3.3）。这类条目占比预计极低，逐条成本可接受。

字符预算：每边界额外 6 字符（`\n####\n`），在 `maxChars*0.8` 预算中可忽略，但 `claimBatch` 计字符时应按发送后文本计（含分隔符），实现时顺手对齐。本轮默认 cap 20→30 的改动同在 claimBatch，下游一并完成；§3.3 的 12 条压力结果支持 30 条量级（配合段数校验+逐条回退兜底，不把探针结论外推为无校验直采）。

### 4.3 收方还原

对每个采纳段：若该条目 `hasHashEscape`，把段内真实换行 `\r\n|\n|\r` → `\#`（复用 rvpacker-txt.ts:101 的 `sanitizeTargetForLine` 语义，但仅对标记过的条目）；未标记条目按现行原样存（真实换行保留）。还原必须在 QA 门禁（260–264 行结构/语义检查）与术语门禁之前完成，使门禁看到的是存储形态文本——注：QA 现无针对 `\#`/换行的特殊规则，转换前后仅换行标记差异，不改变门禁结论。

### 4.4 与冷却/限流的关系（记录，不在本任务验证范围）

批合并把 N 条请求压成 1 条，段数校验失败时的逐条回退会放大请求数；这正是默认 cap 与 proxy+node 对冷却 60s 的调节对象（队 goal 的另一实现任务）。探针约 25 次顺序请求（间隔 0.6s、直连无代理）未见 429，对 60s 数值不构成验证也不构成反证，仅记录。

## 5. 附带发现（供 google-free 适配修复任务）

### 5.1 google-free schema 与实测响应不匹配（现行必然失败）

[api-schemas.ts:119](../../src/domain/translation/api-schemas.ts) 定义内层段元素为 `z.union([z.string(), z.null()])`；
实测 gtx 每段含 `int`（下标 4，如 `null,null,3`）与数组（下标 7、8 为控制信息数组）。`zod.parse` 在
[google-node.ts:28](../../src/infrastructure/nodes/free/google-node.ts) 抛错 → catch 返回 `{ok:false,error}` →
[failure-classifier.ts:56](../../src/application/translation/failure-classifier.ts) 判 `invalid_result`。
现网 DB `nodes.google-free.last_failure_type='invalid_result'` 与此链完全吻合（只读快照：failure_count=0 为最近归零后状态，但 last_failure_type 残留该值）。
修复方向：内层改 `z.array(z.unknown())` 或 `z.union([z.string(),z.number(),z.null()]).or(z.array(...))`，
提取逻辑（30 行仅用 seg[0] 字符串）不变；不建议放松到 `z.any()` 整包 passthrough 裸奔，至少保留「顶层数组」结构约束。

### 5.2 google-internal 直连全空

按适配器 payload 直连 `translate-pa.googleapis.com/v1/translateHtml` 三组样本（单条/两批形态）回包提取文本均为空；
现网 DB 该翻译节点 `last_failure_type='node_error'`、类内默认关闭（google-internal-node.ts:14）但 DB enabled=1。
探针环境为直连无代理，守护进程路径经 `proxyFetch`，故仅结论「该接口在直连下不可用」；下游不得以它验证 `####`，其存活与否待代理路径复验。

### 5.3 Bing 现行批合并实际从不生效

翻译节点 `bing.batch=1`（DB），但 §3.2 实测回包换行必丢 → `parts.length` 恒不等于批长 → 恒走逐条回退。换言之现网 Bing 的批合并是纸面优化、实际逐条计费流量；`####` 改造后 Bing 才真正获得批合并收益。这是本轮改造最实在的收益点。

## 6. 验收要点（给下游实现任务）

1. 单元：`join/split` 往返（含条目内换行、含 `\#` 条目还原、含 `####` 条目被预检剔除出批、段数不符触发逐条）。
2. 集成：mock 适配器回包 `\n####\n` 形态与 Bing 式无换行形态各一例；`src` 内不得再有 `join('\n')` 拼批与按 `\n` 切批的代码；`\#` 发送转换只在 §4.1 的一处。
3. schema：用实测形态的段样本（含 int/数组元素）喂 `GoogleFreeTranslateResponseSchema.parse` 应通过且提取文本正确。
4. `claimBatch` 默认 cap ＝30、字符预算按发送后文本（含分隔符）计。
