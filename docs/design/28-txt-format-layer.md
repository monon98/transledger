# 28 txt 格式层：改名、三结构导出保持与任务命名

基线：Round 6（a9b9c4a）。实现：`src/application/format/txt.ts`（原 `rvpacker-txt.ts` 改名）、
`web/src/main.ts` 导入解析、`src/presentation/http/routes/tasks-routes.ts` 导出分发、
`src/application/task/task-name.ts` 任务默认命名。

## 1 结构与分隔符

txt 家族有两种存储结构，由模板 `separator` 字段区分：

- txt-`<#>`：`原文<#>译文`（默认分隔符，含 IN-GAME 行）；
- txt-`|||`：`原文|||译文`（旧前端纯文本结构，词条资格规则与 `<#>` 完全共享）。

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

按任务存储结构分发（模板存在时）：

- raw 行（注释/空行/无分隔符/首段空）逐字节原样写回；
- 词条行保留 IN-GAME 前缀与原文首段，丢弃全部原译文槽位，分隔符后只填
  台账译文（选中版本 > 最新版本 > 台账 target 的既有优先级不变）；
  台账无译文时写空槽；
- 译文中的真实换行写回为字面 `\#`，保证一行一条目（`\#` 兼容见 doc 27）。

无模板时按 idx 从台账渲染 `原文<#>译文`（含空槽）。导出查询 `?format=txt`
为新值，旧值 `?format=rvpacker-txt` 仍可读；落盘模板 `format` 新写 `'txt'`，
历史 `'rvpacker-txt'` 模板仍可经 `isTxtTemplate` 校验并渲染（含旧版
`hasSeparator: false` 词条行，渲染时补分隔符与台账译文）。

## 5 任务默认命名

`原文件名（不含后缀）-YYMMDD.hhmmss`（本地时间）；无文件名时基名为 `task`。
守护进程侧 `buildDefaultTaskName`（`task-import-routes.ts` 在无显式
name/taskName 时使用），前端侧同规则构造显式名（导入/重试两处）。
