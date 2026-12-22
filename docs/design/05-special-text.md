# 05 · 特殊文本处理

> 现状基线：2026-12-22（HEAD e621eca）

## 文本类型与处理

特殊文本的分类、跳过规则与命中口径以 [30-filtering-and-gates.md](30-filtering-and-gates.md) §1 为唯一权威（注册表 `src/domain/text/rules.ts`，单项谓词 `src/domain/text/special.ts`）；占位符计数与标签保护的门禁判据见 [30-filtering-and-gates.md](30-filtering-and-gates.md) §2.1 与 `src/application/translation/send-text.ts`。本文只记录文本规范化与成人内容路由，不再复述分类表。

| 类型 | 现行处理 |
|---|---|
| 普通文本 | 进入正常翻译队列。 |
| 代码片段 / 变量引用 / ID / 数字元组等 | 由规则注册表判定是否跳过；命中 skip 的条目导入时落 `no_translation`，存量 pending 在队列领取时同样过滤（`queue-service.ts`）。规则清单与全局开关见 [30-filtering-and-gates.md](30-filtering-and-gates.md) §1。 |
| 长文本 | 由调度器 `assembleBatch` 按 `maxChars`（约 80%）切分，不在 `normalizeText` 中处理。 |
| 成人 / 敏感内容 | content-shield 检测后优先路由到 adult-capable 翻译节点，见下文「成人内容」。 |
| 空 / 仅空白文本 | 跳过并标记 skipped；规范化会裁剪首尾空白。 |
| 术语 / 缩写 | 术语命中与 keep/fixed 语义由术语表处理，见 [31-glossary-rules.md](31-glossary-rules.md)。 |

## 非正常字符处理

- `normalizeText`（`src/domain/text/special.ts:18-23`）：先 `text.normalize('NFC')`，再移除零宽字符 `ZERO_WIDTH = /[\u200B-\u200D\uFEFF]/g` 与全部控制字符 `CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F]/g`，最后 `trim()`。
- 控制字符包括 `\t`、`\n`、`\r`（U+0009/U+000A/U+000D），因此多行文本经规范化后会变成单行；旧文档「保留 `\t \n \r`」的说法与现行代码矛盾，已删除。
- BOM（U+FEFF）由零宽字符正则移除，不是单独的编码嗅探步骤。
- 编码检测仅支持 UTF-8 解码 + NFC 归一化；没有 GBK/Shift-JIS 检测或转码分支。非 UTF-8 文件在导入阶段整文件跳过（zip 导入的跳过原因为 `encoding-unsupported`，见 [29-zip-import-export.md](29-zip-import-export.md)）。
- 未发现把不可解码字节写入审计日志的实现。

## 成人内容

- 检测器：`content-shield` ^0.8.0（`package.json`）。`src/application/translation/run/run-entry-signals.ts:1-8` 在模块顶层创建（A4 起由 `run-translation.ts` 拆出，后归入 `translation/run/`）：

  `new ContentShieldDetector({ languages: ['en', 'zh', 'ja'], languageData: { en: EN, zh: ZH, ja: JA }, fuzzyMatching: false, categories: ['sexual'] })`

- `isAdultText`（`run-entry-signals.ts:29-35`）调用 `adultDetector.analyze(text)`，`matches` 非空即视为命中；`batchAdultFlags`（:36-42）使用 `batchAnalyze`。检测异常按未命中（`false`）处理，不阻断翻译。`run-translation.ts` 从该模块导入并重新导出 `isAdultText`，原有测试导入路径不变。
- 检测结果与 `EntryKind` 瞬时路由标签（`entryKindForText`，`run-entry-signals.ts:22-27`）都只在内存中用于调度，**不落库**，也不写审计记录（`run-entry-signals.ts` 注释；全仓无成人内容审计字段）。
- 调度：`src/application/scheduler/scheduler.ts` 约 :118-127，若条目带 `adult` 标记，则先过滤出具备 `adult` 能力的候选节点；没有 adult-capable 候选时**回退到全部候选池**，不报错跳过。代码中不存在 `blocked_adult` 任务/条目状态，`src` 全仓检索零命中；旧文档所述「无可用节点时标记 `blocked_adult` 并跳过」不是现状。
- 旧文档所述「可配置关键词列表 / 未集成现成关键词库 / 人工维护关键词表」已过时：现行为集成 content-shield，使用内置多语言数据，`fuzzyMatching: false`，仅 `sexual` 类别；没有独立的成人关键词配置项。
- `code` 类条目优先本地翻译节点，无本地节点时回退全池防饿死（`scheduler.ts` 约 :114-121）；这是瞬时标签路由，不是持久化分类。

## 限制与约束

- 文本规范化只做 NFC + 去零宽/控制字符 + 裁剪；移除 `\t`/`\n`/`\r` 会改变多行排版，依赖原始换行的格式应在模板/渲染层还原，不能依赖 `normalizeText` 保留。
- 成人内容识别为 content-shield 的 `sexual` 类别近似分类，不模糊匹配；无命中记录、无人工复核队列。
- **短词条（<30 字符）多次翻译确认未实现**：现行没有针对短文本的多轮翻译/结果比对流程。仅术语单条翻译存在「未显式指定翻译节点时按优先级取前 3 个已启用节点共识」的 `translateTermConsensus`（`glossary-term-translator.ts:101`，详见 [12-api.md](12-api.md) 术语节），不要把它泛化为普通短词条规则。
- 旧文档提到的独立占位符遮罩/校验纯函数（`src/domain/translation/mask.ts`、`validate.ts`）已在 Round 3 目录重构中删除；现行占位符/标签门禁见 30 号与 `send-text.ts`。
- UTF-8 批量拼接切分多字节字符的防御属于传输/解码层，不在 `normalizeText` 内；相关约束以实际解码路径和门禁实现为准（本文未展开验证）。
