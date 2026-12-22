# 33 · 翻译节点管理

现状基线：2026-12-22（HEAD e621eca）

> 本文是翻译节点管理的**单一权威入口**：上半部分（§0 概览）一页看懂认领—选翻译节点—发送—冷却链路；下半部分（§1–§6 详细）按代码事实逐层展开。
> 翻译失败分类与重试/切换现行规则已并入本文 §3.4（依据 `src/application/translation/failure-classifier.ts` 与 `run-translation.ts` 现行代码）；旧 23 号设计稿仅作历史说明，见 [归档](../audits/design-history-archive.md#design-23)。
> 维护约定（2026-12-13）：翻译节点管理主题全局只维护本文一份；旧文档相关章节已删除并以指针回链本文，后续新增翻译节点类型、调度策略与管理字段只补本文对应层。
> 口径总则：运行时以 `nodes` 表行（`run-translation.ts` 读取）为准；适配器类字段只是构造默认值，与种子不一致处见 §1.2 表，不以类字段或旧文清单为准。

## 0. 概览：认领到结算一页看懂

```mermaid
flowchart TD
    A[认领批次 claimBatch<br/>queue pending, priority DESC, idx] --> B[先选代理 proxyPool.pick<br/>启用时本批共用一个, 见 §3]
    B --> C{queue.preferred_node 有值且未达 max_concurrent?}
    C -- 有 --> D[直接用该偏好翻译节点]
    C -- 无 --> E[pickNode 选翻译节点<br/>启用/未失败/未冷却, 见 §3]
    E --> F[组批<br/>maxChars×80% 且 ≤30 条, 见 §4]
    D --> F
    F --> G[发送 translate<br/>支持批量则 #### 合并, 否则逐条]
    G -- 成功 --> H[清零 failure_count<br/>recordSuccess / recordPairSuccess]
    G -- 失败 --> I[失败翻译节点+1, 记 last_failure_type<br/>换下一个翻译节点, 代理不变]
    I --> J{还有可用翻译节点<br/>且未达切换上限?}
    J -- 是 --> G
    J -- 否 --> K[统一冷却<br/>限流组合 60s / 配额 12h / 其余 30s, 见 §3]
    K --> L[结算 ledger<br/>门禁与状态机见 30 号文档]
    H --> L
    L --> M[门禁未过?<br/>失败收集阶段串行补译其余节点<br/>全败有版本→待选择；零版本→需重译，见 30/34]
```

| 层 | 回答的问题 | 判定代码 | 详细节 |
| --- | --- | --- | --- |
| 翻译节点模型与注册表 | 有哪些翻译节点、字段从哪来？ | `src/infrastructure/nodes/factory.ts`、`registry.ts`、`migrations.ts` / `seeds.ts` | §1 |
| 接入与验证 | 新翻译节点要满足什么才算接入？ | `TranslationNode` 端口、`verifyNode`、工厂 id 校验测试 | §2 |
| 调度器 | 这条选哪个翻译节点、失败后冷却谁？ | `src/application/scheduler/scheduler.ts` `pickNode` | §3 |
| 批量组装与发送 | 一批几条、怎么拼、拼错怎么退？ | `run-translation.ts` `claimBatch`、`send-text.ts` | §4 |
| 全局并发数 | 同时在飞几个批次？ | `entryConcurrency` 设置与 `effectiveConcurrency` | §5 |
| 管理 UI | 在页面上能改什么？ | `web/src/pages/nodes.ts`、`nodes-routes.ts` | §6 |

两条总规则先记住：**先选代理、后选翻译节点，失败只换翻译节点不换代理**（本批代理在认领时选定全程不变）；**全局并发数 `entryConcurrency` 始终生效**，启用代理时仅额外受可用备选数封顶（§5）。

## 1. 详细：翻译节点模型与注册表

### 1.1 `nodes` 表字段（`src/infrastructure/storage/migrations.ts` 建表 + `repositories/nodes.ts` 列清单）

| 列 | 类型/默认 | 含义与现行用途 |
| --- | --- | --- |
| `id` | TEXT PK | 翻译节点 id，必须与适配器类 `id` 及工厂键一致（§2） |
| `type` | TEXT NOT NULL | 类型串（free/local/paid），用于展示、种子分类与内容路由/profile 过滤：`localEnabled=false` 时滤掉 `local`、`paidEnabled=false` 时滤掉 `paid`；code 条目优先 `type==='local'`（无则回退）；不存在 `paid-api` 适配器 |
| `enabled` | INTEGER DEFAULT 0 | 是否参与调度；运行启动时按此过滤成 `schedNodes` |
| `priority` | INTEGER DEFAULT 0 | 调度排序第一键（§3）、列表排序键（§6） |
| `max_chars` | INTEGER DEFAULT 500 | 组批预算的基数（×80%，§4）；以 DB 值为准，不是类字段 |
| `max_concurrent` | INTEGER DEFAULT 5 | 翻译节点级并发软上限（§3.1/§5）：运行启动映射为 `SchedulableNode.maxConcurrent = max(1, max_concurrent || 5)`，`Scheduler.nodeLimit`/`isNodeAtCap` 按在飞批次数判定；达上限的节点在候选充足时让位，全部达上限或偏好节点无替代时仍可选中 |
| `batch` | INTEGER DEFAULT 1 | 翻译节点是否支持批量合并发送（§4）；任务 profile 的 `batchEnabled=false` 时运行启动强制所有节点 `batch=false`（§4） |
| `adult` | INTEGER DEFAULT 0 | 成人内容能力标志：`item.adult` 为真时 `pickNode` 优先选 `adult=1` 的节点，无 adult 能力候选则回退全池防饿死（§3.1） |
| `config` | TEXT | JSON 配置串，种子写 `'{}'`；翻译节点服务解析为对象，运行发送路径不读它 |
| `circuit` | TEXT DEFAULT 'CLOSED' | 熔断状态列。运行路径不写也不读它；现行冷却是调度器内存 Map（§3），重启即失效 |
| `cooldown_until` | INTEGER DEFAULT 0 | 同上，持久列存在但不参与 `pickNode` 判定 |
| `failure_count` | INTEGER DEFAULT 0 | 失败计数：运行时每次失败 +1、成功清零（会落库）；运行启动时折算为 `failureRate = failure_count/10` 参与排序 |
| `last_failure_type` | TEXT | 最近失败分类（§3 冷却分流的审计留痕），由运行路径失败时写入 |

仓储层 `listNodes` 恒按 `priority DESC, id ASC` 返回全列（显式列清单，非 `SELECT *`）；另有调度行/推送行/启用 id 的窄列查询供启动与推送使用。

### 1.2 翻译节点类型清单（以 `factory.ts` 的 `NODE_CTORS` 为准，逐项核对）

工厂共注册 **9 个具体翻译节点**：`google-free`、`google-internal`、`mymemory`、`bing`、`alibaba`、`lara`、`lingvanex`、`bilibili`、`local-llama`。`NodeRegistry` 只是内存数组（add/list/enabled/get），无健康状态机；进程内有两处装配：工厂 `createNodeRegistry()`/`buildNodeAdapterMap()`（供术语/台账等路由按请求构造），与运行引擎 `run-translation.ts` 启动时逐个 `new` 的硬编码清单——两者 id 集合相同（9 个），无 `paid-api`。

下表并列「适配器类默认」与「DB 种子默认（`seeds.ts`，空表时播种）」；运行时调度读 DB 行（enabled/priority/max_chars/batch/adult/failureRate），类字段只决定验证器可用性检查等读类实例的路径。

| id | type（类/种子） | 类默认 enabled/maxChars/adult | 种子 enabled/priority/maxChars/batch/adult |
| --- | --- | --- | --- |
| `google-free` | free/free | true / 2000 / false | 1 / 10 / 2500 / 1 / 1 |
| `google-internal` | free/free | false / 4000 / false | 1 / 20 / 4000 / 1 / 1 |
| `mymemory` | free/free | true / 90 / false | **0** / 8 / 90 / 0 / 0 |
| `bing` | free/free | true / 5000 / false | 1 / 30 / 5000 / 1 / 1 |
| `alibaba` | free/free | true / 5000 / false | 0 / 5 / 500 / 0 / 0 |
| `lara` | free/free | true / 5000 / false | 0 / 5 / 500 / 0 / 0 |
| `lingvanex` | free/free | true / 5000 / false | 0 / 5 / 500 / 0 / 0 |
| `bilibili` | free/free | true / 450 / false | 0 / 4 / 450 / 0 / 0 |
| `local-llama` | local/local | false / 2000 / true | 0 / 1 / 1000 / 0 / 1 |
| `paid-api`（仅种子行，无适配器实现） | — / paid | 无实现类（旧 `paid/` 已删除） | 0 / 1 / 4000 / 1 / 1 |

两个现行事实须写明，避免误读：

- **`local-llama` 是桩实现**：`translate()` 恒返回 `ok:false, error:'local model disabled by default'`。行被启用（DB `enabled=1`）也只会贡献失败计数与换翻译节点，不会真的调用本地模型。
- **`paid-api` 无适配器实现**：只有 `seeds.ts` 种子行；工厂 `NODE_CTORS` 与运行引擎都未注册它，旧 `paid/` 已删除。调度选中时运行路径的适配器映射取不到实例，回退构造 `GoogleFreeNode`——即页面上启用 `paid-api` 并不会发出付费请求。
- 类与种子不一致处（以 DB 种子/现行库行覆盖的为准）：`google-free` 类 2000 vs 种子 2500、`alibaba/lara/lingvanex` 类 5000 vs 种子 500、`local-llama` 类 2000 vs 种子 1000、`google-internal` 类默认关 vs 种子开、多个翻译节点 adult 类值 false vs 种子 true。旧文那张「翻译节点 maxChars 参考表」以类字段抄录，不再维护。

### 1.3 适配器端口

端口 `TranslationNode`（`src/domain/translation/node-port.ts`）只有五项：`id`、`type`、`enabled`、`maxChars`、`adult` 与 `translate(req)`。`TranslateRequest.proxy` 可选（`{host, port, protocol}`）；现行免费适配器把 `req.proxy` 透传给 `proxyFetch`，缺省即直连，不支持的适配器可忽略该字段。端口无 capabilities 对象——批量/字符上限/成人标志的调度取值全部来自 DB 行（§1.1），不来自类。

## 2. 详细：接入与验证

新翻译节点接入是指：新增一个 `TranslationNode` 实现并让它进得了注册表、进得了 `nodes` 表、过得了验证器。旧 §4.3 的十步验收表里只有与代码对应的项保留如下；其余项代码不强制（见表后说明）。

| # | 要求 | 代码依据（不满足的后果） |
| --- | --- | --- |
| 1 | 实现 `TranslationNode`：`id`/`type`/`enabled`/`maxChars`/`adult`/`translate()`，`translate` 返回 `{text, ok, error?}` | 端口类型；工厂与验证器按它构造与调用 |
| 2 | 在 `factory.ts` 的 `NODE_CTORS` 注册，键与类 `id` 字段一致 | `listNodeIds()`/`createNodeById()` 以键为准；`tests/unit/nodes/node-factory.test.ts` 校验键=id，不一致测试红 |
| 3 | 在运行引擎装配清单中可被构造（`run-translation.ts` 的硬编码 `NodeRegistry.add(new XxxNode())` 序列与适配器映射） | 只注册工厂不进运行清单时，调度选中该 id 也取不到自己的适配器、回退 google-free（同 `paid-api` 现状） |
| 4 | 在 `nodes` 表有行（id/type/enabled/priority/max_chars/batch/adult），且 `enabled=1` 才参与调度 | 运行启动只把 DB 启用行装进 `schedNodes`；无行或未启用则 `pickNode` 永不选中，种子外新翻译节点须自备行 |
| 5 | 过 `verifyNode`（`src/application/nodes/verifier.ts`）真实执行项：正常文本 `Hello world` 与探针文本 `probe text sample` 调用返回 `ok`；空输入与超限文本（`maxChars+10`）调用不崩溃（detail 只记录 accepted/rejected，不断言） | 验证器第 2、7 步以 `r.ok` 判 passed；第 1、3 步恒 passed 只记录形态。`tests/unit/nodes/verifier.test.ts` 示例即按此口径 |
| 6 | `node.enabled` 为 true（验证器 availability 步） | 第 10 步 `passed = node.enabled`；类默认关的翻译节点（如 google-internal 类字段）过不了此步，须以启用实例验证或先在实例上置开 |

逐项核对结论——旧文 §4.3 十步中**不保留**的项（无代码强制对应）：术语表剥离/`fixed_renderings` 检查、`/health` 与 `/translate`（代码无此验证路径）、成人内容 3–5 条实测定级、QPS 并发 1–20 + 50 条连续记录、批量成功率 ≥99%、模拟超时验证重试与熔断、健康检查自动降级。其中 `timeout-config`/`retry-on-failure`/`error-classification`/`batch-boundary`/`rate-limit` 在验证器里恒 `passed:true` 的是占位记录（detail 写死为 default 10s / node handles internally 等），不是真实校验，不得当作通过标准引用。验证记录路径 `tests/results/verification-YYYY-MM-DD.md` 亦无代码引用，不作要求。

## 3. 详细：调度器（`src/application/scheduler/scheduler.ts`）

### 3.1 选翻译节点：过滤 → 排序 → 负载感知加权轮询

`pickNode(item, failedSources, avoidNodeId?, proxyKey?)` 三步：

1. **过滤**（`eligibleNodes`，`scheduler.ts` `:103-129`）：只留 `enabled`（指已装进调度器的 `schedNodes`，即 DB 启用行且未被 profile 开关过滤）、不在本条 `failedSources`、不在翻译节点级冷却、且（传入 proxyKey 时）不在该 `proxyKey::nodeId` 组合冷却中的翻译节点。随后依次：**并发软门控**——`max_concurrent` 已满（`isNodeAtCap`）的节点先退出候选，全部候选都达上限时保留全集防饿死；**避开上次节点**——`avoidNodeId` 命中时先剔除，剔除后为空才保留；**内容路由**——`item.kind === 'code'` 时若有 `type === 'local'` 候选则只留本地节点，否则回退；`item.adult` 为真时若有 `adult` 能力候选则只留它们，否则回退全池。
2. **排序**（`sortNodes`）：`priority` 高者优先；同优先级批量翻译节点优先；再 `maxChars` 大者优先；最后 `failureRate` 低者优先。其中 `failureRate` 不是实时值——运行启动时按 `failure_count/10` 从 DB 行折算后冻结为快照，本轮运行中成功清零不回写该快照（落库的 `failure_count` 在下轮启动才生效）。
3. **负载感知加权轮询**（smooth weighted round-robin）：在排序结果上用动态权重分摊选择次数，避免最高优先级翻译节点独占。权重由 `NodeLoadTracker` 的运行时观测计算：
   - `okRate`（调用可用率）、`placeholderRate`（占位符校验通过率）、`batchMatchRate`（成功非空批回包的分隔符匹配率）分别经 EWMA（alpha=0.2）平滑；有样本时按 `0.25+0.75*okRate`、`0.5+0.5*placeholderRate`、`0.5+0.5*batchMatchRate` 折减，无样本项不惩罚。
   - 延迟：成功调用样本 ≥5 时，以候选翻译节点中最快成功延迟为基准，因子 `clamp(最快延迟/本翻译节点延迟, 0.35, 1)`；成功样本不足不惩罚。失败调用不计入延迟，避免快速失败伪装成低延迟翻译节点。
   - 在飞负载：权重再除以 `1 + nodeInFlight`，在健康度相同时优先空闲翻译节点。
   - 单翻译节点最终权重下限 0.05，坏翻译节点仍有探索机会；无观测或权重相等时选择序列退化为原顺序轮询（`a,b,c,a,b,c`）。
   - 观测由 `createRunTranslationService` 创建一个 `NodeLoadTracker` 并注入每次运行的 `Scheduler`，因此同一服务实例内的任务共享近期观测；进程重启后清零。运行路径在每次 `adapter.translate` 后上报调用结果/耗时，在占位符校验后上报通过/失败，在成功非空批回包后上报分隔符是否匹配。

内容路由已生效（旧文「adult 不参与路由/无 adult-capable 回退」已过时）：`item.kind` 与 `item.adult` 是认领时按原文瞬时计算的标签（不落库，`entryKindForText` / `batchAdultFlags`，adult 检测取 sexual 类别且关闭模糊匹配）；认领前瞻窗口（候选行前 30 条）内任一条为 adult，则整批 `item.adult=true`，优先 adult 节点。配额感知未实现（`load-aware` 仅作用于选择权重，不动态修改翻译节点 `priority`、`max_concurrent` 或全局并发上限）。`queue.preferred_node` 是显式偏好通道：认领时若该节点已达 `max_concurrent`，`claimBatch` 用 `sched.pickNode` 改选替代节点，无替代时才沿用偏好节点；未被改选时认领与运行发送两处直接使用偏好节点 id，不再做启用/冷却复查。agent 实际发送路径（`processOne`）同样读取该偏好值，不再二次 `pickNode`。

### 3.2 重译避开上次翻译节点

`avoidNodeId` 来源（认领时算、本批选取时传入、批内换翻译节点时续传同一值）：队列行 `avoid_node` 优先；否则有版本行时取 `entry_versions` 最新行 `node_id`；否则 `ledger` 行 `state='needs_retranslate'` 时取其 `node_id`。`eligibleNodes` 先把该翻译节点从候选中剔除，**仅当剔除后为空才保留其可选**——即所有其他翻译节点不可用时才允许复用上次翻译节点。

### 3.3 失败换翻译节点与冷却（统一在全部失败后生效）

批内发送失败时（分类判据与重试/切换规则见 §3.4）：当前翻译节点落库 `failure_count+1`、`last_failure_type=<失败类型>`，加入本条 `failedSources`，代理不变，调 `pickNode` 换下一个翻译节点；切换上限 `MAX_SWITCHES = max(3, schedNodes.length)`，达上限或无可用翻译节点即耗尽（`nodeLoopExhausted=true`，供 30 号结构耗尽判定）。**失败途中不立即冷却**：任一翻译节点本轮最终成功（`batchSuccess`），则先前失败翻译节点不进冷却（只留失败计数）；只有本条全部翻译节点失败（`entrySuccess=false`）时才统一按失败类型进冷却：

| 失败类型 | 冷却方式 | 冷却时长 |
| --- | --- | --- |
| `rate_limited` | 组合冷却 `recordPairFailure(proxyKey, nodeId)`，只挡该代理下该翻译节点，不冷却翻译节点本身 | 60s（`pairCooldownMs`） |
| `quota_exhausted` | 翻译节点冷却 `recordFailure` | 12h |
| 其余（`node_error`/`rejected`/`invalid_result`/`unknown`、以及 `term_placeholder`/`structure_failed`） | 翻译节点冷却 `recordFailure` | 默认 30s（`cooldownMs`）；连续失败满 3 次升为 `max(cooldownMs, 5min)` 长冷却（OPEN），到期自然放行试探（HALF_OPEN），成功清零回 CLOSED |

成功结算：落库 `failure_count=0`，调度器 `recordSuccess` 清内存失败计数、`recordPairSuccess` 清该组合冷却。注意运行路径只写 `failure_count`/`last_failure_type` 两列，§1.1 的 `circuit`/`cooldown_until` 持久列不被运行路径读写；原 `node-service.ts` 已删除，熔断状态汇总至 Scheduler（见附录）。

失败条目的后续去向（回队列/终态）属结算状态机，见 [30-filtering-and-gates.md](30-filtering-and-gates.md) §3，不在本文展开。

### 3.4 翻译失败分类与重试/切换策略

**失败分类**（`src/application/translation/failure-classifier.ts` `classifyTranslationFailure`，返回 `node_error` / `rejected` / `rate_limited` / `quota_exhausted` / `invalid_result` / `unknown`）：输入 `resp{ok,text,error,source?,sourceText?}`、可选 `httpStatus` 与原文（字符串或 `{sourceText?,source?}` 选项）；`msg=(resp.error??'').toLowerCase()`，`text=(resp.text??'').trim()`，`sourceText` 取显式参数，缺省回退 `resp.sourceText ?? resp.source`。按以下顺序首个命中即返回：

1. `rate_limited`：`httpStatus===429`，或 `msg` 含独立数字 `\b429\b`、`too many requests`、`rate limit`。
2. `quota_exhausted`：`msg` 含 `quota`、`exhausted` 或 `limit exceeded`。
3. `node_error`：`msg` 含 `econnreset`、`etimedout`、`fetch failed`、`timeout`、`econn`，或 `httpStatus>=500`，或 `msg` 含独立三位 `5xx`（`/\b5\d{2}\b/`）。其后一条兜底：`resp.ok===false && text==='' && msg!==''` 且 `msg` 含 `network`/`socket`/`aborted` 同样归 `node_error`。
4. `invalid_result`（空译文）：`text===''` 且 `resp.ok===true`。
5. `invalid_result`（长度比）：`sourceText` 非空且 trim 后长度 >0、`text` 非空时，`ratio = text.length / sourceText.trim().length`；`ratio < 0.1 || ratio > 10` 即 `invalid_result`。`text` 已 trim，`sourceText` 仅按 `.trim().length` 取长度；不做 CJK 或其他字符归一化，直接按原始长度比；注意判定在拒绝短语之前。
6. `rejected`：`text.toLowerCase()` 含任一拒绝短语（`REJECTION_PHRASES = ['i cannot', "i'm sorry", 'i am unable', 'cannot translate', 'refuse']`，子串匹配）。
7. `resp.ok===false`：`text===''` → `invalid_result`（如 `ok=false` 且空文本的失败响应），否则 `unknown`。
8. 其余（含 `ok=false` 且文本非空但未命中前述规则）→ `unknown`；`ok=true` 且空文本已在第 4 步命中 `invalid_result`。

同文件导出 `isProxyRetryable(type)`（仅 `node_error`）与 `isProviderSwitch(type)`（`rejected`/`invalid_result`/`rate_limited`/`quota_exhausted`/`unknown`）；现行运行路径不据此换代理，所有失败都在同一固定代理下换翻译节点重试。

**重试与换节点**（`run-translation.ts`）：

- **不换代理**：`fixedProxyArg`/`fixedUsedProxy` 在认领批次时确定，整个节点循环与失败收集阶段不变。`proxyAttempts` 与局部 `maxProxyRetries` 仅声明未使用；`proxyPool.maxProxyRetries` 默认 3（32 号 §5）但现行调度不消费，不存在旧稿「node_error 换代理重试 N 次」。
- **换节点循环**：每次节点尝试后若未成功，落库 `UPDATE nodes SET failure_count=failure_count+1, last_failure_type=?`，把该节点加入 `failedSources`，`nodeSwitches++`；达 `MAX_SWITCHES = max(3, schedNodes.length)` 或 `pickNode(item, failedSources, avoidNodeId, fixedUsedProxy)` 返回空即循环耗尽。换节点沿用同一代理组合键参与 `rate_limited` 组合冷却判定；上一次节点避让仍按 §3.2。
- **成功判定不只看 `ok`**：批量/逐条返回 `ok` 后，还对每个成功文本做术语占位符严格计数与结构检查。全部成功条目都在结构或占位符上失败时，本轮不算成功：`anyPf && !anySf` 记为 `term_placeholder`，否则 `structure_failed`，写入 `last_failure_type` 并以同代理换下一个节点。只有至少一条通过结构/占位符检查才 `batchSuccess=true`；此时落库 `failure_count=0`、`sched.recordSuccess(nodeId)`、`sched.recordPairSuccess(fixedUsedProxy,nodeId)`、`entrySuccess=true` 并停止换节点。结构/占位符失败的候选不写 `entry_versions`（占位符失败）或按其他失败原因入册/结算，见 §4 与 30 号。
- **冷却只在整轮全败后统一执行**：`!entrySuccess` 时遍历 `failedAttempts`——`rate_limited` 调 `sched.recordPairFailure(fixedUsedProxy, nodeId, err, 60000)` 只冷却（代理+节点）组合 60s，不冷却节点本身；`quota_exhausted` 调 `sched.recordFailure(nodeId, err, 12h)`；其余调 `sched.recordFailure(nodeId, err ?? type)`（默认 30s，连续失败计数 ≥3 时升为 `max(cooldownMs, 5min)`）。中途失败的节点若之后有节点成功，只保留已写入的 `failure_count`/`last_failure_type`，不进冷却。
- **失败收集阶段**（结算为待选择后的串行补译，`run-translation.ts` `:844-913`）仍用固定代理与 `sched.pickNode(item, tried, avoidNodeId, fixedUsedProxy)` 逐个尝试未试节点；候选 `!r.ok` 时用同一分类器分类，按 `rate_limited` 组合 60s、`quota_exhausted` 12h、其余默认冷却该候选节点后继续；门禁全过的候选被采纳为 `translated`，全败按 30/34 号规则留待选择或降级 `needs_retranslate`。该阶段的占位符校验与版本入册规则见 §4。

## 4. 详细：批量组装与发送

组批发生在认领层 `claimBatch`（`run-translation.ts`），不是调度器：

- **上限**：候选批字符预算 = `floor(翻译节点 max_chars × 80%)`（`TARGET_RATIO=0.8`，与 §3.1 的 DB 行 `maxChars` 取数一致），且条数封顶 **30 条**（`BATCH_CAP`）。计量口径为发送后文本（标签保护后）长度，后续每条计入分隔符 6 字符（`\n####\n`）；第一条即使单条超预算也必入批（空批时不拒绝），其后累计超预算即停。
- **分隔**：支持批量的翻译节点（DB 行 `batch=1` 且批内条数 >1）用 `joinBatch` 以独占一行 `####`（`\n####\n`）拼接为一次 `translate` 调用，回包按同一独占行正则切分（段不做 trim）；翻译节点 `batch=0` 或单条时逐条调用同一翻译节点同一代理。
- **切分段数不符回退**：只有翻译节点成功返回且文本非空的批量响应才按独占行 `####` 切分并与批内条数比对（翻译节点失败或空响应另记，不计为分隔符错误）；段数 ≠ 批内条数时记警告（含 `expectedParts`/`actualParts`/`mismatchType`/`emptySegments`）并在**同一翻译节点、同一代理**下逐条重发，不换翻译节点、不换代理。
- **字面 `####` 预检**：候选内任一条源文含字面 `####`，该批改单发第一条（其余条目留待再认领），避免假边界吞后文——预检只看候选批，不改其后批次。
- **发送前预处理**：认领时统一按序走 `send-text.ts`——先 `applyTermPlaceholders`（术语占位符，见下），再 `toSendText`（字面 `\#` → 真实换行），再 `protectTags`（HTML 标签/Twine 宏 `<<...>>`/`<...>` → `⟦i⟧`，与术语 `⟦T{n}⟧` 命名空间隔离）；形成独立 `protectedTags`/`termPlaceholders` 元数据，原始源文另存 `sourceText` 供台账与门禁。单行调用式等文本形态的跳过保护规则见 [30-filtering-and-gates.md](30-filtering-and-gates.md) §1（`call-expression` 等谓词），本文只点到此衔接。

#### 4.0 术语占位符（`⟦T{n}⟧`，权威定义）

术语占位符是发送链路常开规则（2026-12-22 仍无可配置开关，无 env/settings 开关；不回写历史稿 28-term 的探针口径，旧稿仅见[归档](../audits/design-history-archive.md#design-28-term)）。实现全部在 `src/application/translation/send-text.ts`，运行接入在 `run-translation.ts`：

- **替换**（`applyTermPlaceholders(text, terms)`）：发送前把原文命中的术语替换为独立编号的 `⟦T{n}⟧`（`⟦`=U+27E6、`⟧`=U+27E7）。输入为运行级术语快照 `batchTerms`（任务级优先于全局，见 31 号 §4.4）：按精确 `term` 去重、首条生效；`keep` 全部参与（即使同名有 fixed 也以 keep 为准），`fixed` 仅在固定译文非空且无同名 keep 时参与；再用统一匹配器 `containsTerm`/`replaceTermMatches`（大小写敏感、字面量精确、ASCII 词边界）筛出命中项，按术语长度降序逐个替换。每处命中分配只增不复用的独立 token（`T0`、`T1`……），已插入 token 的片段不再参与后续术语匹配；还原值 `restore`：`keep` 用术语原文、`fixed` 用固定译文。原文为空、术语为空、无命中或原文已含 `⟦T{n}⟧`（碰撞）时整条跳过、占位列表为空，走原门禁兜底。识别到本批原文命中术语时，认领把非 code 的首条 `kind` 提升为 `keep`（仅影响路由标签）。
- **校验**（`validateTermPlaceholders(text, placeholders)` / `termPlaceholdersOk`）：在**术语还原前**的引擎回包文本上执行。先做受控改形归一：仅当存在期望 token 时，把引号/括号包裹的 `“T0”`、`"T0"`、`【T0】`、`[T0]`、`（T0）` 等以及半剥括号 `⟦T0`、`T0⟧`、`⟦T0♪` 还原为标准 `⟦T0⟧`；完全剥括号的裸 `T0` 不归一化，按缺失计。随后对回包中所有 `⟦T\d+⟧` 计数：每个期望 token 恰出现一次；缺为 `missing`、多于一次为 `duplicate`、出现不在期望集合的 token 为 `unexpected`；三类原因皆无才 `ok=true`。无占位符的条目校验恒通过。`termPlaceholdersFixedIntact(text, placeholders)` 是保留原文用细口径：每个 `fixed` token 恰一次且无 unexpected，允许 keep token 缺失/重复；`kind` 缺失按非 fixed 处理。
- **还原**（`restoreTermPlaceholders(text, placeholders)`）：归一化→严格校验→把每个 token 尽量替换为 `restore` 值，返回 `{text, ok}`；校验失败仍尽力还原已出现的 token 供落库/门禁继续执行，但 `ok=false` 判负。
- **运行结算接入**（`run-translation.ts` 结算段）：标签/换行还原之后调用占位符还原，`placeholderFailed = !restored.ok`，`termGateOk=false`；`gateFailNames` 首位记 `term-placeholder`（其次 `term-gate`、QA 失败项名）。在还原术语占位符之前的回包上取 `rawText`：`placeholderOnlyKeepFailed = placeholderFailed && termPlaceholdersFixedIntact(rawText, b.termPlaceholders)`。占位符失败时按统一状态机结算：空译文（trim 后为空）且门禁未过 → `untranslated` 并保留队列行；非空则落 `retranslated`（待选择/失败收集），不写 `entry_versions`。保留原文自动判定的唯一放行例外是“仅 keep 占位符失败且 fixed 完整”（`keepOriginalHit` 条件 `rr.ok && !termGateOk && (!placeholderFailed || placeholderOnlyKeepFailed)`），可结算 `kept_original`；fixed 丢失不被吞进保留原文。
- **候选入册与补偿**：主批次路径逐条 `validateEntryPlaceholders(bb, x.text, nodeId)`，只有无占位符或校验通过才 `recordAttemptVersion`；全部成功条目都结构/占位符失败时本轮节点不算成功，按 §3.4 以 `term_placeholder`（仅占位符失败）/`structure_failed` 记失败并换下一节点。失败收集阶段 `evaluateCollectedCandidate(bb, rawReturned, candId)` 先对 `rawReturned` 调同一校验并上报统计，再还原标签/换行/占位符后过术语门禁与 QA；只有 `ev.placeholderOk` 的候选才 `recordAttemptVersion`，门禁全过（`passAll` 要求占位符通过、术语门禁通过、结构与语义皆过且文本非空）才采纳为 `translated` 并清除版本行。
- **节点统计与日志**：凡是条目带占位符且进入校验（主批次、补偿候选），`recordNodePlaceholderValidation(taskId,nodeId,placeholders,validation)` 累计该节点本次运行统计——`placeholderChecks++`、`placeholderPass/Fail++`、按 `reasons` 累加 `placeholderReasons`、把该条期望 token 加入 `placeholderStrings`；运行结束 `nodeStats` 输出每节点 `placeholderStats: {checks, passed, failed, reasons, strings(排序去重)}`；`Scheduler.recordPlaceholderValidation(nodeId, ok)` 同步喂 `NodeLoadTracker` 的占位符通过率权重。校验失败写 warn 日志 `term placeholder validation failed; translation not recorded`（含 `taskId/idx/nodeId/reasons/missing/duplicated/unexpected/placeholders`）。失败不写 `entry_versions`，但节点统计与调度观测照常累计。
- **与批分隔/`\#`/标签的关系**：占位符在组批前按条替换，组批仍用 `joinBatch` 即 `BATCH_SEPARATOR='\n####\n'`；`splitBatchResult` 按 `/\r?\n####\r?\n/` 切分且段不 trim；回包先经占位符严格计数，再按“还原标签（`restoreTags`，`⟦i⟧` 查 `tags[i]`，越界原样保留交 QA）→ 原含 `\#` 时 `restoreHashEscape` 把换行转回字面 `\#` → 还原术语占位符”的顺序形成最终文本，最后过术语门禁与结构/语义 QA。字面 `####` 预检只决定候选批单发第一条（见上），不改变占位符规则。

调度器 `Scheduler.assembleBatch` 有同为 80% 的等价实现，但 `src` 内无调用方；现行 daemon 发送路径只经 `claimBatch` 组批。旧文「调度器内部等待下一条攒批」的描述不成立——攒批是认领时一次性取齐候选批，无等待凑批的队列行为。

`localEnabled`/`paidEnabled`/`batchEnabled` 三个 Profile 开关已接入运行路径（`run-translation.ts` `:304-322`，旧文“守护进程不读取/仅 CLI 存在”已过时）：任务运行启动时读 `tasks.profile`，经 `[^A-Za-z0-9_-]` 净化后为空则用 `default`，读取工作目录 `config/profiles/<name>.json`。文件缺失时三开关全开（保持守护进程既有行为，`catch` 吞解析异常也维持全开）；文件存在时 `localEnabled = raw.localEnabled === true`、`paidEnabled = raw.paidEnabled === true`、`batchEnabled = raw.batchEnabled !== false`（字段缺省同 `profile-loader.ts` 语义：local/paid 关、batch 开；与 `loadProfile` 默认值一致）。生效方式：在 DB `enabled=1` 的节点集上过滤 `type==='local'`（若 localEnabled=false）与 `type==='paid'`（若 paidEnabled=false），随后 `sched.setNodes` 装进调度器；`batchEnabled=false` 时把所有节点映射为 `batch=false`，忽略其行 `batch` 值、一律逐条发送。因此本任务内 local/paid 节点是否可选由 DB 启用行与 profile 开关共同决定，批量合并由 DB `batch` 与 `batchEnabled` 共同决定；`profile-loader.ts` 的 `loadProfile` 是独立 JSON 读取函数，运行路径采用上述等价内联解析。

## 5. 详细：全局并发数语义

- **设置**：全局单一配置 `entryConcurrency`（存 `app_settings`），默认 **5**，有效范围 1–200。端点：`GET /settings/entry-concurrency`、`POST /settings/entry-concurrency {value}`（`ops-routes.ts`）。写接口严格校验 JSON body：只允许 `{value: number}`，`value` 必须为 1–200 的整数；字符串、布尔、小数、空值、越界值、额外字段和非对象均返回 400 `{error}`，不取整、不钳制、不落库。读接口对历史遗留值保持兼容：向下取整，大于 200 按 200，非数值或小于 1 回落默认 5。保存成功返回 `{ok:true,value}`，持久化异常返回 500 `{error:'failed to save entry concurrency'}`。
- **语义**：任务启动时读一次全局值，worker 数 = 有效并发数；**全局值始终生效**，不是翻译节点级也非任务级——无代理时有效值即全局值，有代理时取 `min(全局, 可用备选数)`（见下）。改配置在当前运行不即时生效，下一轮 `runTask` 重新读取。
- **代理备选封顶**：代理池启用且 `activeCount() < 全局值` 时，有效并发封顶为备选数，并打警告日志、广播 `concurrency-capped` 事件（带 `totalSlots`/`activeProxies`）供页面提示；公式 `effectiveConcurrency = max(1, min(全局, 启用代理 ? 备选数 : 全局))`。
- **翻译节点级 `max_concurrent` 是软上限（已生效）**：运行启动把 DB 行映射为 `SchedulableNode.maxConcurrent = max(1, max_concurrent || 5)`；`Scheduler.nodeLimit/isNodeAtCap` 按 `inFlightCounts` 判定，认领批次 `acquireNode` 登记、批次结束 `releaseNode` 释放。`eligibleNodes` 先剔除达上限节点，但仅当存在未达上限候选时生效——全部候选都达上限时保留全集防饿死；`claimBatch` 对偏好节点 `preferred_node` 也只在达上限且 `pickNode` 有替代时才改选；运行发送段 `recordCall`/`recordPlaceholderValidation`/`recordBatchOutcome` 与在飞数进入动态权重。因此它不是硬上限：并发 worker 仍由全局有效值决定，单节点在飞可因“全部达上限仍放行”或偏好节点无替代而超过 `max_concurrent`。在飞批次统计的 `cap` 即全局有效值、`totalSlots` 即全局设置值，页面展示的「条数」是批次 worker 数不是词条数。

## 6. 详细：管理 UI

页面 `web/src/pages/nodes.ts`（翻译节点管理页，与全局并发数输入框同页）：

| 展示列 | 来源 | 可编辑 |
| --- | --- | --- |
| 翻译节点 | `GET /nodes` 的 `id`，长 ID 可换行 | 否 |
| 类型 | 中文徽标（免费/付费/本地/未识别）+ 原始 `type` 等宽标识 | 否 |
| 状态 | 已启用/已禁用徽标；有失败记录时附 `失败 N 次` 与中文失败类型，冷却未到期时附剩余分钟提示 | 否 |
| 启用 | 复选框（勾选态 = enabled） | 是 |
| 优先级 | 数字文本框 | 是（安全整数；非法时标红提示并保留草稿，不发请求） |
| 最大字符（`max_chars`） | 直显，空值显示 — | **否**（页面只读展示，改值须直接改库行） |
| 能力 | 批量、NSFW 各自显示「支持/不支持」 | **否** |

- **筛选与排序**：默认仅显示「已启用且类型为 `free`」的翻译节点；勾选「显示隐藏的翻译节点」后展示全部（含禁用、付费、本地及未识别类型），禁用行以浅底色区分。服务端 `GET /nodes` 与前端均按 `priority DESC, id ASC` 排序；保存成功后使用响应里的最新节点回写本地列表并按新优先级重排。页脚显示「显示 X / 共 Y · 已启用 A · 已禁用 B · 已隐藏 H」。
- **刷新与编辑保护**：载入或保存中显示状态，失败时展示后端错误并提供「重试」按钮，不静默吞错。后台刷新与保存重排后尽量恢复行内编辑焦点；优先级输入框仍有未保存草稿时，刷新不会用服务端旧值覆盖草稿。单行单字段保存期间禁用该控件，避免重复提交；网络或服务端失败时回滚到最近一次已保存值并提示。成功提示说明后续调度使用新配置。
- **全局并发编辑**：输入框支持 1–200 的十进制整数（去首尾空白，允许前导零并规范化为数值）；前端在发送前校验并提示，保存中禁用按钮，成功后回填服务端返回值，失败时保留用户草稿和 `aria-invalid` 状态供修改重试。后台刷新不覆盖未保存的并发草稿；保存仍只在下次开始翻译时生效。
- **写端点**：页面与旧兼容入口共用严格校验：body 必须是 JSON 对象，只允许 `enabled: boolean`、`priority: safe integer` 且至少包含其一；不转型、不忽略未知字段。校验失败返回 400 `{error}`；空 ID 或节点不存在返回 404 `{error:'node not found'}`；持久化异常返回 500 `{error:'failed to update node'}`；成功返回 `{ok:true,node}`。`POST /nodes/:id` 与旧端点 `POST /nodes/:id/enabled` 行为一致，旧端点也不再忽略同请求携带的 `priority`；同值保存同样返回成功。无新增/删除翻译节点、无改 `max_chars`/`batch`/`adult` 的端点——这三项的当前编辑途径是直接改 `nodes` 表行。
- **测试**：严格校验与两端点行为由 `tests/unit/nodes/node-update.test.ts`、`tests/integration/http/node-management-validation.test.ts` 覆盖；前端展示与草稿校验由 `tests/unit/web/format/node-format.test.ts` 覆盖。

## 7. 详细：调度补充——开关、内容路由、耗时与全局预算（2026-12-15）

- Profile 三开关：守护进程按任务 profile 名读 config/profiles/<name>.json（localEnabled/paidEnabled/batchEnabled），据此过滤 local/paid 翻译节点、batch 关时全部翻译节点按单条送译；文件缺失全开保现行行为，字段缺省同 profile-loader。
- 内容路由（瞬时标签、不落库）：认领时按原文现算 EntryKind（code/keep/plain）与 adult 标记（content-shield sexual 类别检测，关模糊匹配）。code 类优先本地翻译节点、adult 条目优先 adult 能力翻译节点，无候选时均回退全池防饿死；批量认领前瞻窗口（前 30 条）内出现 adult 条目则整批按 adult 选翻译节点。
- 任务耗时：tasks.run_started_at/run_finished_at（运行启停各写一次，取最近一次运行），GET /tasks 透出 runDurationMs，前端列表「耗时」列（进行中显示已运行时长）。
- 全局预算与资源压力：GlobalBatchBudget 模块级共享在飞计数+FIFO 队列，上限取条目并发设置与代理可用数较小者；ResourcePressureMonitor 以 RSS 占上限百分比三级（80% 高压暂停放行/65% 滞后解除/60% 中压不递增，env TRANSLATE_MEM_* 可调）+ 事件循环 p95 判定，状态变化落 resource pressure transition 观测日志。
- load-aware 观测：翻译节点级调用数/成功/失败/总耗时按任务×翻译节点累计，运行结束在 task run done 落 nodeStats 供权重分析；nodeStats 另含每个翻译节点的 `placeholderStats`（checks/passed/failed/reasons/strings，字符串为该翻译节点实际校验到的术语占位符集合），占位符校验失败同时落 warn 日志（taskId、idx、nodeId、reasons、missing/duplicated/unexpected、placeholders），便于后续比较不同占位符形态。`separatorStats` 记录批量分隔符回包情况：attempts 覆盖全部批量调用，failedResponses 为 r.ok=false，emptyResponses 为 r.ok=true 但文本为空，二者单独计数、不混入分隔符匹配；成功非空回包按实际段数与批大小计入 matched 或 mismatched，并细分 tooFew/tooMany 与 emptySegments。`batch separator count mismatch` 警告仅在成功非空回包段数不符时记录，并带 expectedParts/actualParts/mismatchType/emptySegments；失败/空回包改记 `batch response unavailable`。上述观测同时经 `NodeLoadTracker` 实时反馈到 §3.1 的调度权重；单测 `tests/unit/scheduler/load-aware.test.ts`，运行路径接线集成测试 `tests/integration/translation/load-aware-observations.test.ts`。
## 附录：与旧文档的关系

| 旧文档 | 与本文关系 |
| --- | --- |
| 旧翻译节点/调度文档（已删除） | 仅作历史说明：翻译节点模型、调度排序、冷却、批量与管理 UI 以本文 §1–§7 取代；旧文 §4.5 三开关与 §4.3 十步验收中无代码对应的设想（§2、§4 已逐项核对舍弃）不再沿用；旧稿「翻译节点失败换代理重试」已由「先选代理后选翻译节点、失败只换翻译节点」取代 |
| [设计稿 23（归档）](../audits/design-history-archive.md#design-23) §3.5/§8/§11 翻译节点段 | 仅作历史说明：翻译节点表字段、重译避翻译节点、调度签名的演进史以本文 §1.1/§3 取代；**失败分类与重试/切换现行规则已并入本文 §3.4**，不再引用 23 号作现行依据 |
| [设计稿 24（归档）](../audits/design-history-archive.md#design-24) F1/§5.1/§6.1 翻译节点段 | 仅作历史说明：翻译节点按优先级排序、可编辑字段与只读能力列以本文 §6 为准 |
| [30-filtering-and-gates.md](30-filtering-and-gates.md) §1、§3 | 单行调用等文本保护谓词与结算状态机仍以 30 号为准，本文 §4 只指针衔接 |

- 熔断汇总（2026-12-16）：原 node-service 的 CircuitState 与 Scheduler 的失败冷却重叠，汇总为 Scheduler 一份实现——recordFailure 连续失败 ≥3 次升级 5 分钟长冷却（OPEN），到期自然放行试探（HALF_OPEN），recordSuccess 清计数与冷却（CLOSED）；显式 cooldownMs 优先（如配额耗尽 12h）；circuitState()/failureCount() 为只读观测视图。node-service.ts 已删，nodes 表三列保留未用。单测 tests/unit/scheduler/circuit.test.ts。
- 任务耗时汇总日志（2026-12-16）：task run done 落 durationMs（全程）/claimMs（claimBatch 累计）/translateMs（各翻译节点翻译累计）/otherMs（结算+预算等待等余量）四段，nodeStats 每翻译节点含 totalMs，供 load-aware 调参分析。
