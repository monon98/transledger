/**
 * HTTP 路由公共 schema 片段。
 * 只抽跨路由重复且无业务差异的结构；请求校验与刻意省略 body schema 的路由例外仍留在注册处。
 */
/** 构造全必填字符串路径参数 schema（如 `:id`、`:taskId/:idx`）。 */
export function pathParamsSchema(...names: [string, ...string[]]) {
  return {
    type: 'object',
    required: names,
    properties: Object.fromEntries(names.map((name) => [name, { type: 'string' }])),
  };
}
