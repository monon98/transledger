/**
 * HTTP 路由公共 schema 片段。
 * 只抽跨路由重复且无业务差异的结构；请求校验与刻意省略 body schema 的路由例外仍留在注册处。
 */
/** 路径参数的默认含义；接口可覆盖同名参数以补充更具体的语义。 */
const PATH_PARAM_DESCRIPTIONS: Record<string, string> = {
  id: '路径资源 ID（按接口确定：任务、翻译节点、术语条目或产物记录）',
  taskId: '任务 ID',
  idx: '词条在任务内的序号（从 0 开始的整数）',
  term: '术语原文（路径中按 URL 编码传输）',
  jobId: '异步任务 ID（术语翻译任务或全量校验任务）',
  versionId: '词条版本记录 ID（待选译文版本）',
  '*': '静态资源在 dist-web 下的相对路径',
};
/** 构造全必填字符串路径参数 schema（如 `:id`、`:taskId/:idx`）。 */
export function pathParamsSchema(...names: [string, ...string[]]) {
  return {
    type: 'object',
    required: names,
    properties: Object.fromEntries(names.map((name) => [name, { type: 'string', description: PATH_PARAM_DESCRIPTIONS[name] ?? '路径参数：该接口所操作的资源标识' }])),
  };
}
