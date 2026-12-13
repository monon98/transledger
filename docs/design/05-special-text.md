# 05 · 特殊文本处理

## 文本类型与处理

| 类型 | 识别 | 处理 |
|---|---|---|
| 正常文本 | 默认 | 直接翻译 |
| 占位符丰富 | 正则 `{x}`/`%s`/`%d`/`\n`/HTML | 遮罩 → 翻译 → 还原；校验占位符完整 |
| 代码片段 | 含 `var`/`;`/`{}` 等 | kind=code，可跳过或专用节点 |
| 变量引用 | `$gameXxx.value`、`248 \|\| $gameMap.mapId` 等纯 $ 表达式 | 跳过（reason=code） |
| ID token | `EV001`、`fog4`、`item_001` 等编号标识 | 跳过（reason=id） |
| 数字元组 | `65,145,65,0.75`、`2, 2` 等坐标串 | 跳过（reason=numeric） |
| 短词条 (<30 字符) | 长度 | 多次翻译确认（顺序多次翻译 + 结果比对/确认），不并行 |
| 长文本 | 长度 | 分句/分段，respect maxChars |
| 成人/敏感 | 关键词分类器 | 路由到 adult-capable 节点 |
| 非正常字符 | 编码检测 | 见下 |
| 纯术语/缩写 | 术语表 | keep_english，不翻译 |
| 数字/百分比 | 正则 | 保留原文 |

## 非正常字符处理

- 编码检测：仅 UTF-8 解码 + NFC 归一化；**未实现** GBK/Shift-JIS/BOM 编码检测与解码。BOM 剥离通过零宽字符正则间接处理（U+FEFF）。
- 控制字符：移除所有 C0/C1 控制字符（U+0000-U+001F、U+007F-U+009F），**包括** tab/newline/CR（与旧文档"保留 \t \n \r"矛盾，以代码为准）。 `\x00-\x08, \x0B, \x0C, \x0E-\x1F`（保留 `\t\n\r`）。
- 零宽字符：剥离 ZWSP/ZWNJ/ZWJ/BOM。
- 异常 Unicode：NFC 归一化；未记录不可解码字节到审计日志。
- 超长无分隔：由调度器 assembleBatch 按 maxChars 80% 切分，非 normalizeText。
- 空/空白文本：跳过，标记 skipped。

## 成人内容

- 分类器：**可配置关键词列表**（包含常见成人词条），低成本。
- 关键词来源：**未集成** GitHub 现有库；关键词由配置/术语流程提供，可配置、可热更新；建议排除模糊词。
- **关键词精度**：排除模糊词（come/back/kill/hit 等），避免误判；关键词表数据驱动、可审计；Bilibili 等聊天型节点 `adult=false`（会改写敏感内容），成人内容路由到 capable 节点。
- 路由：adult=true 节点优先；无可用节点时标记 `blocked_adult` 并跳过（不静默失败）。
- 审计：记录分类结果与路由决策。

## 占位符与遮罩校验

- 翻译后比对占位符集合；缺失/多余 → QA 失败 → 自动修复或重翻。
- **遮罩严格校验**：Keep-English token（`XNAME{n}X`）必须完整往返；位置式修复禁止；标记不匹配 → QA 失败 → 重翻。

## 跳过翻译的文本规则（注册表）

规则集中在 `src/domain/text/rules.ts` 注册表，单项谓词在 `src/domain/text/special.ts`，顺序即优先级。命中 skip 规则的条目导入时落 `ledger.state='no_translation'`（`state_reason` 取规则原因）；存量 pending 条目在队列领取时同样被过滤（`src/application/queue/queue-service.ts`），不会发往翻译节点（状态不变，重新导入才落终态）。

| 规则 id | reason | 谓词 | 命中口径（保守） |
|---|---|---|---|
| `numeric` | numeric | `isNoTranslationText` | 纯整数/小数/千分位/百分比/编号串/日期/数字元组（多段逗号数字组，含坐标串形态）；含字母、货币符号前缀不命中 |
| `pure-code` | code | `isPureCodeText` | 围栏块、代码关键字+代码标点、控制语句、箭头、短赋值式、cmdlet 形式（大写 Verb-Noun+`-参数`，如 `Add-Type -TypeDefinition @`）、命令参数串（单词+逗号数字参数列，如 `box,48,48,0,0`）等；正常句不命中 |
| `dollar-ref` | code | `isVariableRefText` | 纯 `$ident(.ident/[index])*` 变量链，或仅由 $链+数字+比较/逻辑运算符组成的表达式；正文提及 $ 变量不命中 |
| `id-token` | id | `isIdTokenText` | 无空白整串：字母+≥2位数字（EV001）、小写词+1位数字（fog4）、数字+字母（1080p）、带数字蛇形（item_001）、无数字小写蛇形键名（≥2 下划线，`welcome_to_adorevia`；单下划线如 `use_item` 不命中）、长字母数字交错 token（≥16 位且字母数字切换 ≥2 次）；专名/普通词/R2D2 类短交错名、全大写词组+数字的显示标签（`MOUSE ICON 48`，同形 `LEVEL 5` 应译）不命中 |
| `pascal-command` | command | `isPascalCaseCommand` | 无空白大驼峰指令（GoTo、PlaySE）；普通单词 Hello 不命中 |

## 限制与约束
- 编码检测仅 UTF-8 + NFC；不支持 GBK/Shift-JIS/BOM 解码。
- `normalizeText` 移除所有控制字符，包括 `\t`/`\n`/`\r`，会改变多行文本格式。
- 成人内容分类为简单子串匹配，无外部关键词库集成；关键词需人工配置与审计。
- 占位符/遮罩校验与 UTF-8 损坏防御在文档中有描述，占位符遮罩/校验的旧纯函数实现（`src/domain/translation/mask.ts`、`validate.ts`）已于 Round 3 目录重构删除（零引用死代码，见 docs/audits/architecture-audit-archive.md）；现行特殊文本处理在 `src/domain/text/special.ts` 与 application 层。
- **UTF-8 损坏防御**：批量拼接可能切分多字节字符；保留解码校验 + per-entry fallback 三层防御。


