# 29 · zip 导入与往返导出

基线：六项问题处理批次（2026-12-13）。实现：`src/application/format/zip.ts`（解析/渲染/打包）、
`src/presentation/http/routes/task-import-routes.ts`（`POST /tasks/import-zip`）、
`src/presentation/http/routes/tasks-routes.ts`（`GET /tasks/:id/export?format=zip`）、
`web/src/main.ts`（`startZipImportFlow` 导入面板）。

## 1 限额

| 项 | 值 | 说明 |
|---|---|---|
| 单 zip 包 | 100MB | `ZIP_LIMITS.maxArchiveBytes`（`src/application/format/zip.ts`） |
| 单文件（txt/json） | 50MB | 超限文件跳过（skipped，原因 `file-too-large`），不整包失败 |
| 文件数 | 200 | 超限拒绝整包（导入失败） |
| 解压总大小 | 500MB | 超限拒绝整包 |

传输层：`server-app.ts` bodyLimit 110MB（100MB 文件 + multipart 开销）、multipart `fileSize` 100MB。

## 2 导入（一层目录）

- 遍历压缩包条目：公共顶层文件夹只用于扫描判定（剥离后判定是否含 `/`），**原路径保留**用于导出；剥离后含 `/` 的深层路径不解析、跳过并原样保留（见 §4）。
- **扩展名门禁**：只认 `.txt` / `.json`（不分大小写）；`.md` 等其它扩展名整文件跳过（`unsupported-extension`），不再按内容嗅探误纳 readme 类文件。
- **内容判定**（扩展名通过后按内容嗅探）：txt 三种分隔（`<#>`/`|||`/`\t` 分隔行）、JSON 数组（元素含 string `source`）、JSON 映射（值全为 string）。txt 无分隔行逐行跳过、全无词条的整文件跳过（`no-entries`）；JSON 无可用条目整文件跳过。
- 非 UTF-8 文件跳过（`encoding`）；格式不匹配跳过（`format-mismatch`）。
- 每文件产出条目，`idx` 在任务内全局累计偏移（`entryStart`），防跨文件撞号；模板（txt）/骨架（JSON 源文件原文）落盘 `data/tasks/<id>/`，`manifest.json` 记录 `files[]`（路径/格式/entryStart/模板名）与 `skippedFiles[]`（路径/原因/副本名）。
- 解析在导入阶段同步完成，报告随导入响应返回（`report[]`：`{ name, status: 'imported'|'skipped', reason?, entries? }`，另含整包 `totalEntries`/`skipped` 计数）。前端导入面板逐文件展示：成功文件普通行、跳过/失败文件红色标识（`.status-failed`）；后端导入完成经 WS `task-imported`（轮询兜底）弹完成提示。multipart 字段与文件 part 顺序无关（`req.parts()` 全量收集，兼容浏览器 FormData 字段在文件之后）。

## 3 翻译流程

zip 导入与普通导入共用 `runTaskImport`（`src/application/task/task-import-service.ts`）：术语继承+补充提取、基任务译文复用（hash+kind，见 [07](../product/07-incremental-tasks.md)）、跳过规则分流（[05](05-special-text.md)）、队列与翻译主循环不变。

## 4 导出（往返）

`GET /tasks/:id/export?format=zip` 按原压缩包结构输出：

- 解析过的文件按原路径导出（含公共顶层文件夹层级，如 `pack/a.txt` 仍在 `pack/` 下）；
- txt：按落盘模板逐行回填（raw 行原样，词条行保留原文首段+分隔符+台账译文，见 [28](28-txt-format-layer.md)）；
- JSON：**以源文件原文为模板**做字面替换（数组元素 `target` 字面量替换/插入、映射值字面量替换），保持键序与原格式排版（不再整表重解析重排版）；空 `source`/空键条目不计入译文序号、保留原值，防错位（回归用例钉死）；
- 跳过文件（深层路径/不支持扩展名/超限/非 UTF-8/不匹配/无词条）按原始字节经 `skipped<i>.bin` 副本**完整还原**进导出包；
- 无 manifest 的历史任务按条目文件渲染兜底。

## 5 已知限制

- 只解析一层目录（公共顶层剥离后）；更深层文件只还原不翻译。
- JSON 模板替换处理标准形态（元素含 string `source`，可选 string `target`；映射值全 string）；非标准形态在导入端即被判定不匹配跳过。
- 单文件 50MB / 整包 100MB 为硬限额，超限走跳过/拒绝路径而非分片。
