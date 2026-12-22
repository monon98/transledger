# 29 · zip 导入与往返导出

> 现状基线：2026-12-22（HEAD `c6f8040` + A4 文件拆分工作树改动）

实现：`src/application/format/zip.ts`（解析/渲染/打包）、
`src/presentation/http/routes/task-import-routes.ts`（`POST /tasks/import-zip`）、
`src/presentation/http/routes/tasks/tasks-export-routes.ts`（`GET /tasks/:id/export?format=zip`，A4 自 `tasks-routes.ts` 拆出并归入 `routes/tasks/`）、
`web/src/import-flow.ts`（`startZipImportFlow` 导入面板与 `waitForImportCompletion` 轮询兜底）。

## 1 限额

| 项 | 值 | 说明 |
|---|---|---|
| 单 zip 包 | 100MB | `ZIP_LIMITS.maxArchiveBytes`（`src/application/format/zip.ts:15-19`），超限抛 `ZipImportError('too-large')` |
| 单文件（txt/json） | 50MB | `maxFileBytes`；超限文件跳过（skipped，原因 `file-too-large`），不整包失败 |
| 文件数 | 200 | `maxFiles`；超限拒绝整包（`ZipImportError('too-many-files')`） |
| 解压总大小 | 500MB | `maxTotalBytes`；超限拒绝整包（`too-large`） |

传输层：`server-app.ts` bodyLimit 110MB（100MB 文件 + multipart 开销）、multipart `fileSize` 100MB。路由 `POST /tasks/import-zip` 使用 multipart，字段与文件 part 顺序无关（`req.parts()` 全量收集，兼容浏览器 FormData 字段在文件之后）。

## 2 导入（一层目录，`POST /tasks/import-zip`）

- 遍历压缩包条目：公共顶层文件夹只用于扫描判定（剥离后判定是否含 `/`），**原路径保留**用于导出；剥离后含 `/` 的深层路径不解析、跳过（原因 `nested-path`）并原样保留（见 §4）。
- **扩展名门禁**：只认 `.txt` / `.json`（不分大小写）；`.md` 等其它扩展名整文件跳过（`unsupported-extension`），不再按内容嗅探误纳 readme 类文件。
- **内容判定**（扩展名通过后，`detectZipFileKind` / `parseZipFile`，`zip.ts:99-158`）：
  - JSON 数组：`json-array`，要求为**非空 JSON 数组**，且每个元素是**纯字符串**（解析时转成 `{ source: 元素 }`）**或**含 string `source` 的对象（可选 string `target`）；其它元素形态（数字、null、无 string `source` 的对象等）不视为有效 JSON 数组。旧文档「只接受含 string source 的对象」已过时。
  - JSON 映射：`json-map`，顶层对象的值必须全为 string。
  - txt：三种分隔（`<#>` / `|||` / `\t` 分隔行），分别对应 `txt-sep` / `txt-pipe` / `txt-tab`。
  - 其它：`detectZipFileKind` 返回 null（含非标准 JSON 形态、`.json` 文件不含合法 JSON 形态、无匹配分隔符的 txt），整文件跳过（`format-mismatch`）；解析成功但 `source` 全为空的整文件跳过（`no-entries`）。压缩包条目解压失败跳过（`extract-failed`）。
- 非 UTF-8 / 解码失败文件跳过，原因为 **`encoding-unsupported`**（`zip.ts:267` 附近）；旧文档写的 `encoding` 已不是现行原因值。
- 每文件产出条目，`idx` 在任务内全局累计偏移（`entryStart`），防跨文件撞号；模板（txt）/骨架（JSON 源文件原文）落盘 `data/tasks/<id>/`，`manifest.json` 记录 `format: 'zip'`、`files[]`（路径/格式/entryStart/模板名等）与 `skippedFiles[]`（路径/原因/副本名）。
- 解析在导入阶段同步（在本次请求内）完成，逐文件报告随导入响应返回：`{ ok: true, id, name, importing: true, report: { files, totalEntries } }`。`report.files[]` 每项 `{ name, status: 'imported'|'skipped', reason?, entries? }`；另有整包 `totalEntries`。缺文件返回 400 `missing-file`、读取失败 `read-failed`、zip 解析/限额错误 400 `{ ok:false, error: code, message }`；无任何可用条目返回 400 `{ ok:false, error:'no-matching-files', message, report }`。
- 任务名默认：zip 文件名去 `.zip` 后缀 + `-YYMMDD.hhmmss`（本地时间，`buildDefaultTaskName`）；body 可显式传 `name`/`taskName`、`id`（缺省同默认名），重复 id 返回 409 `{ ok:false, error:'task already exists', id }`。导入中的任务不允许启动/恢复，见 [12-api.md](12-api.md)。
- 前端导入面板逐文件展示解析报告：成功文件普通行，跳过/失败文件红色标识（`.status-failed`）；后端导入完成由 WS `task-imported` 事件通知，另有 `waitForImportCompletion` 轮询兜底（见 [11-web-ui.md](11-web-ui.md)「实时推送」现状：当前客户端 WS 首次连接未建立）。

## 3 翻译流程

zip 导入与普通导入共用 `runTaskImport`（`src/application/task/task-import-service.ts`）：术语继承+补充提取、基任务译文复用（hash+kind，见 [07](../product/07-incremental-tasks.md)）、跳过规则分流（[30-filtering-and-gates.md](30-filtering-and-gates.md) §1、[05-special-text.md](05-special-text.md)）、队列与翻译主循环不变。

## 4 导出（往返，`GET /tasks/:id/export?format=zip`）

路由在 `tasks-export-routes.ts`（`registerTaskExportRoutes`，A4 前位于 `tasks-routes.ts:101-157`），按 `data/tasks/<id>/manifest.json` 判定并调用 `renderZipFiles`：

- **manifest 门禁**：显式 `format=zip` 时，若 `manifest.json` 缺失、读取失败或 `isZipManifest` 校验不通过，返回 **404 `{ error: 'zip manifest not found' }`**；**不**从条目文件临时兜底重打包。无 `format` 参数且任务无有效 zip manifest 时，不进入 zip 分支，落现有导出分支（JSON 模板/普通 JSON，或在存在 rvpacker 模板时走 rvpacker txt 导出）。`renderZipFiles(manifest, files, targets)`（`zip.ts:507-555`）只接受 `ZipManifest`，不存在「无 manifest 历史任务按条目文件渲染兜底」的现行实现（该旧说法已删除）。
- 解析过的文件按原路径导出（含公共顶层文件夹层级，如 `pack/a.txt` 仍在 `pack/` 下）。
- txt：按落盘模板逐行回填（raw 行原样，词条行保留原文首段+分隔符+台账译文，见 [28-txt-format-layer.md](28-txt-format-layer.md)）。
- JSON：**以源文件原文为模板**做字面替换（数组元素 `target` 字面量替换/插入、映射值字面量替换），保持键序与原格式排版（不再整表重解析重排版）；空 `source`/空键条目不计入译文序号、保留原值，防错位（回归用例钉死）。导入解析时纯字符串数组元素规范化为 `{ source }`，对象元素取 `{ source, target? }`，随后统一附加 `kind`（`json-array`/`json-map`）。
- 跳过文件（深层路径/不支持扩展名/超限/非 UTF-8/不匹配/无词条）按原始字节经 `skipped<i>.bin` 副本**完整还原**进导出包。
- 导出的最终产物命名由 `tasks-routes.ts` 决定：`<taskId>.json` / `<taskId>.txt` / `<taskId>.zip` 并登记产物管理（`artifact-<taskId>`）；不是旧文档的 `{原始文件名}.zh`。
- 性能现状（已实现，不是建议）：`applyJsonEdits`（`zip.ts:409-424`）为单遍拼接（逐编辑段 `slice` 追加到 parts 后 `join('')`），复杂度与文本长度 + 编辑数线性相关，不再是「每次编辑 `slice` 拼接整串」的 O(编辑数×文本长度)；历史背景见 [设计历史归档 · 36](../audits/design-history-archive.md#design-36)。

## 5 已知限制

- 只解析一层目录（公共顶层剥离后）；更深层文件只还原不翻译。
- JSON 模板替换处理标准形态：元素为纯字符串或含 string `source` 的对象（可选 string `target`）；映射值全 string。非标准形态在导入端即被判为不匹配跳过（`format-mismatch`/`no-entries`）。
- 单文件 50MB / 整包 100MB / 文件数 200 / 解压总量 500MB 为硬限额，超限走跳过/拒绝路径而非分片。
- 导出 zip 依赖任务目录内的有效 `manifest.json`；manifest 丢失后无法从条目文件重建压缩包，只能走非 zip 导出分支。
