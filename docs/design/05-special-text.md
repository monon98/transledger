# 05 · 特殊文本处理

## 文本类型与处理

| 类型 | 识别 | 处理 |
|---|---|---|
| 正常文本 | 默认 | 直接翻译 |
| 占位符丰富 | 正则 `{x}`/`%s`/`%d`/`\n`/HTML | 遮罩 → 翻译 → 还原；校验占位符完整 |
| 代码片段 | 含 `var`/`;`/`{}` 等 | kind=code，可跳过或专用翻译节点 |
| 变量引用 | `$gameXxx.value`、`248 \|\| $gameMap.mapId` 等纯 $ 表达式 | 跳过（reason=code） |
| ID token | `EV001`、`fog4`、`item_001` 等编号标识 | 跳过（reason=id） |
| 数字元组 | `65,145,65,0.75`、`2, 2` 等坐标串 | 跳过（reason=numeric） |
| 短词条 (<30 字符) | 长度 | 多次翻译确认（顺序多次翻译 + 结果比对/确认），不并行 |
| 长文本 | 长度 | 分句/分段，respect maxChars |
| 成人/敏感 | 关键词分类器 | 路由到 adult-capable 翻译节点 |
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
- **关键词精度**：排除模糊词（come/back/kill/hit 等），避免误判；关键词表数据驱动、可审计；Bilibili 等聊天型翻译节点 `adult=false`（会改写敏感内容），成人内容路由到 capable 翻译节点。
- 路由：adult=true 翻译节点优先；无可用翻译节点时标记 `blocked_adult` 并跳过（不静默失败）。
- 审计：记录分类结果与路由决策。

## 占位符与遮罩校验

占位符计数与标签保护的门禁判据统一见 [30-filtering-and-gates.md](30-filtering-and-gates.md) §2.1（`placeholder-count`/`tag-sequence`）；发送前标签占位保护见 `src/application/translation/send-text.ts`。

## 跳过翻译的文本规则（注册表）

规则清单、命中口径与优先级统一维护在 [30-filtering-and-gates.md](30-filtering-and-gates.md) §1（注册表 `src/domain/text/rules.ts`，谓词 `src/domain/text/special.ts`）；本节旧表已删除，当前以 30 号 §1 为准（22 条通用 skip + 1 条 rvpacker tag）。命中 skip 的条目导入时落 `no_translation`，存量 pending 条目在队列领取时同样过滤（`queue-service.ts`）。全局代码片段过滤开关（`app_settings.filterCodeSnippets`，默认开启）关闭时仅 `code` 类规则不生效，`numeric` / `id` / `command` 仍照常跳过；接口、生效范围与存量释放见 30 号 §1。

## 限制与约束
- 编码检测仅 UTF-8 + NFC；不支持 GBK/Shift-JIS/BOM 解码。
- `normalizeText` 移除所有控制字符，包括 `\t`/`\n`/`\r`，会改变多行文本格式。
- 成人内容分类为简单子串匹配，无外部关键词库集成；关键词需人工配置与审计。
- 占位符/遮罩校验与 UTF-8 损坏防御在文档中有描述，占位符遮罩/校验的旧纯函数实现（`src/domain/translation/mask.ts`、`validate.ts`）已于 Round 3 目录重构删除（零引用死代码，见 docs/audits/architecture-audit-archive.md）；现行特殊文本处理在 `src/domain/text/special.ts` 与 application 层。
- **UTF-8 损坏防御**：批量拼接可能切分多字节字符；保留解码校验 + per-entry fallback 三层防御。
