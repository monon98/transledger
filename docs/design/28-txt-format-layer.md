# 28 txt 格式层：改名、三结构导出保持与任务命名

现状基线：2026-12-22（HEAD e621eca）

本文只定义 **txt 文本格式层**（初版基线 Round 6 a9b9c4a）；zip 导入/打包/清单往返导出归 [29-zip-import-export.md](29-zip-import-export.md)，JSON 结构导出与模板回填在 29 及 `tasks-routes.ts`，二者不在本文重复。实现：`src/application/format/txt.ts`（原 `rvpacker-txt.ts` 改名）、
`web/src/import-flow.ts` 导入解析、`src/presentation/http/routes/tasks/tasks-export-routes.ts` 导出分发（A4 自 `main.ts` / `tasks-routes.ts` 拆出并归入 `routes/tasks/`）、
`src/application/task/task-name.ts` 任务默认命名。

## 1 结构与分隔符

txt 家族有两种存储结构，由模板 `separator` 字段区分：

- txt-`<#>`：`原文<#>译文`（默认分隔符，含 IN-GAME 行）；
- txt-`|||`：`原文|||译文`（旧前端纯文本结构，词条资格规则与 `<#>` 完全共享）。

自动识别（`detectTxtSeparator`/`hasTxtEntryLine`）：任一行按 `<#>` 构成词条即判 `<#>`，否则任一行按 `|||` 构成词条即判 `|||`，都不命中返回空；`<#>` 优先。解析 `parseTxt` 先去 BOM，按 `\r\n|\n|\r` 分行，换行风格记入模板 `eol`（源文含 CRLF 用 CRLF，否则 LF）；`sniffTxt` 用于导入嗅探，`isTxtTemplate` 接受 `format:'txt'` 或历史 `'rvpacker-txt'`。

JSON 结构不走本层（导出为 `{原文: 译文}` 映射，键=source、值优先台账 target）。

## 2 词条资格（两分隔符共享）

逐行判定，命中即入条目，否则仅由模板保留行序：

- `<!>` 开头为注释行，永不翻译；空行同样永不入条目；
- 无分隔符行不入条目（旧行为是整行为原文入条目，本轮收紧）；
- 分隔符首段 trim 为空的行不入条目；
- 其余行入条目：首段为原文，其后各段为待选译文槽位，导入时最后非空槽位
  作为既有译文写入条目 target（与 JSON/其他格式一致，复用既有译文）。

## 3 IN-GAME 例外（保留并打标）

`<!>IN-GAME DISPLAYED NAME: <原文><#>译文` 是注释行例外：按普通词条导入，
条目附 `inGame: true` 标记（供翻译规则注册表 `src/domain/text/rules.ts`
的 rvpacker 作用域打标 `in-game-name`；新格式值 `txt` 与旧值 `rvpacker-txt`
均触发该作用域）。导出时保留 `<!>IN-GAME DISPLAYED NAME: ` 前缀原样。

## 4 导出保持

按任务存储结构分发（模板存在且经 `isTxtTemplate` 校验时）：

- raw 行（注释/空行/无分隔符/首段空）逐字节原样写回；
- 词条行保留 IN-GAME 前缀与原文首段，丢弃全部原译文槽位，分隔符后只填台账译文（`resolveTarget`：状态为 `retranslated`/`needs_retranslate` 时回退 `source`，否则选中版本 > 最新版本 > 台账 `target`）；
  导出仅对 `target` 非空且状态不是 `untranslated`/`failed` 的词条写入该译文，其余命中词条行写空槽；
- 译文中的真实换行（`\r\n`/`\n`/`\r`）写回为字面 `\#`，保证一行一条目；`raw` 行不参与清洗，逐字原样输出（`\#` 发送/还原规则见[设计稿 27（归档历史说明）](../audits/design-history-archive.md#design-27)，现行发送定义在 33 号 §4/`send-text.ts`）。

无可用 txt 模板时 `renderTxtFromEntries` 按 idx 升序从台账渲染 `原文<#>译文`（仅含 `source` 非空且状态不是 `untranslated`/`failed` 的行，无译文写空槽，换行 `\n`）。导出查询 `?format=txt` 为新值，旧值 `?format=rvpacker-txt` 仍可读；落盘模板 `format` 新写 `'txt'`，历史 `'rvpacker-txt'` 模板仍可经 `isTxtTemplate` 校验（要求 `format` 为 `'txt'`/`'rvpacker-txt'`、`separator` 非空字符串、`eol` 为 `'\r\n'` 或 `'\n'`、行只能是 raw 或带 `idx/prefix/segments/hasSeparator` 的 entry）并渲染：`renderTxt` 对 raw 行原样输出，对 entry 行一律 `${prefix}${segments[0] ?? ''}${separator}${清洗后译文或空}`（历史 `hasSeparator:false` 词条行同样补分隔符与当前译文）。

**导出分发（`tasks-export-routes.ts` `GET /tasks/:id/export`）**：

- `format` 为空时按原始产物结构分发：`data/tasks/<id>.rvpacker.json` 存在（可读）→ 视为 `txt`；否则若存在合法 zip 清单（`data/tasks/<id>/manifest.json` 且 `isZipManifest`）→ `zip`；否则走 JSON/默认骨架分支。显式 `?format=zip` 走 zip；`?format=txt` 或 `rvpacker-txt` 走本层文本分支；其余走到 JSON 分支（有 JSON 骨架时渲染）。
- 文本分支：优先读 `data/tasks/<id>.rvpacker.json` 并用 `renderTxt` 渲染（需通过 `isTxtTemplate`）；读取/校验失败则用 `renderTxtFromEntries` 回退。产物写 `data/output/<id>.txt`，登记 artifact `artifact-<id>-rvpacker`（内容指纹 `exportFp` 未变时 `serveCachedArtifact` 直接回缓存流，保留期 `artifactRetentionDays` 默认 7 天）；响应头 `Content-Type: text/plain; charset=utf-8`、`Content-Disposition: attachment; filename="<id>.txt"`。
- zip/json 分支、清单结构、限额与导入解析分别以 [29-zip-import-export.md](29-zip-import-export.md) 与 `src/application/format/zip.ts` 为准。

## 5 任务默认命名

`原文件名（不含后缀）-YYMMDD.hhmmss`（本地时间）；无文件名时基名为 `task`。
实现 `src/application/task/task-name.ts`：`stripFileExtension` 先 trim，取最后一个 `.` 之前部分；点在首字符（如 `.hidden`）或无点时原样；`buildDefaultTaskName` 对空基名回落 `task`。`formatTaskStamp` 用本地时间生成恒 13 字符的 `YYMMDD.hhmmss`（月日时分秒各两位补零，年份取后两位）。`buildDefaultTaskName(fileName, date=new Date())` 返回 `<base>-<stamp>`；显式传入的 `name`/`taskName` 优先，不走本规则（见 `buildDefaultTaskName` 文件头注释与 `task-import-routes.ts` 调用）。

守护进程侧 `buildDefaultTaskName` 由 `task-import-routes.ts` 在无显式 `name`/`taskName` 时使用（文件导入取 `sourceFileName`，zip 导入取 `zipBase`）；前端 `web/src/import-flow.ts` 的 `buildDefaultTaskNameWeb` 按同一规则构造显式任务名（导入与重试两处调用），并通过同一 `hasTxtEntryLine` 规则识别 `<#>`/`|||`。测试锚点：`tests/unit/task/task-name.test.ts`。
