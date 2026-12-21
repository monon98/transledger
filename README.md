# TransLedger · 译账台

> **本地翻译任务的账本与调度台** —— 每一条译文都有据可查，每一次运行都可恢复续跑。

[![Node](https://img.shields.io/badge/Node-%3E%3D22.5-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Fastify](https://img.shields.io/badge/Fastify-000000?logo=fastify&logoColor=white)](https://www.fastify.io/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Default Port](https://img.shields.io/badge/port-62163-blue)](docs/design/30-filtering-and-gates.md)

把一部几十万词条的长篇作品交给翻译引擎，最怕的不是慢，而是**中途断了就得重来、译坏了没人拦、译完了对不回原文件**。TransLedger 为此而生：它把导入的每一行文本变成台账里的一条记录——状态、译文、历史版本、用过的翻译节点、失败原因、每一次尝试都落盘保存；关机、断网、换机器，重启后从断点接着跑。相同原文只翻一次，术语与标签被门禁守住，译完按导入时的原文件形状逐行回填。

无论是 RPG Maker 工程、Twine 叙事、游戏脚本，还是成千上万行的普通文本，TransLedger 都把它当成一本要长期经营的账：**导入有据、翻译有门禁、失败有出口、导出有形状**。

---

## ✨ 核心能力

- 📥 **增量导入与复用** —— 基于已有任务创建新任务时，相同原文直接继承已翻译完成的译文，只翻新增与变更部分；任务内同原文也只翻一次（运行复用），不重复消耗翻译节点配额。
- 📦 **ZIP 保形往返** —— 一层或多层目录的 txt/json 压缩包按原结构导入，导出时逐文件回填：目录层级、文件格式、键序、缩进、未解析文件全部原样还原，整包完整还原。
- 🧾 **台账状态机** —— 每条词条有明确状态与诊断原因（未翻译 / 翻译完成 / 需重译 / 待选择 / 无需翻译 / 保留原文 / 翻译失败），历史译文版本留痕可回选，暂停、续跑、删除都有确定的归宿。
- 🛡️ **双重门禁** —— 术语门禁守住人名与固定译法（keep 保留原文、fixed 须用指定译文）；结构/语义门禁检查占位符、特殊字符运行、HTML/Twine 标签序列与长度比例，标签名被译、宏被吞都会被拦下。
- 📚 **术语治理** —— 导入自动抽取候选术语并按频次自适应过滤；继承基任务术语再补新词；删除保留术语时，相关词条自动设为需重译（译文不改）；
- 🔀 **翻译节点与代理调度** —— 多翻译节点按优先级与失败率轮换，先选代理端点再选翻译节点，失败只换翻译节点、全失败才冷却；代理支持订阅导入、控制台手动添加端点、定时刷新、健康检查、备选池自动补齐与订阅失败自动下线。
- ♻️ **过滤前置** —— 纯数字、代码行、调用表达式、控制码、ID、notetag 等无需翻译的文本在导入时就被分流，不浪费翻译节点调用；任务列表页提供全局「过滤代码片段」开关（默认开启），关闭后仅放行代码类（`code`）规则、数字/ID/命令仍跳过；译文等于原文的拟声/感叹/专名短语有逃生门，不会卡在门禁失败里无限重试。
- 🔍 **全量校验审校** —— 一键审校翻译完成条目的门禁合规度，并通过审校释放被误判的终态（误保留、门禁未过、误跳过、误标记），存量账目越用越干净。

## 🗺️ 流水线一图看懂

```mermaid
flowchart LR
    A[导入 TXT / JSON / ZIP] --> B{增量复用命中?}
    B -- 是 --> C1[继承译文与状态]
    B -- 否 --> C2{命中跳过规则?}
    C2 -- 是 --> C3[no_translation 不入队]
    C2 -- 否 --> D[入队未翻译]
    D --> E{同 hash 已有翻译完成兄弟?}
    E -- 是 --> F[复用译文走门禁]
    E -- 否 --> G[翻译节点翻译]
    F --> H{术语 + QA 门禁}
    G --> H
    H -- 过 --> I[入账为翻译完成]
    H -- 未过 --> J{保留判定 / 无可译形态?}
    J -- 是 --> K[kept_original]
    J -- 否 --> L[retranslated 待选择]
    I --> M[按原文件形状导出]
    K --> M
    C3 --> M
```

## 🚀 快速开始

环境要求：Node.js >= 22.5（见 `.nvmrc`）、pnpm 12。

```bash
# 安装与构建
pnpm install
pnpm build

# 启动守护进程（默认端口 62163）
pnpm start
# 打开控制台
open http://localhost:62163/ui
```

开发模式（直接跑 TypeScript、免构建）：

```bash
pnpm dev    # tsx src/runtime/daemon/server.ts
```

启动后在 **任务列表** 导入文件或 ZIP 包，点「开始翻译」即可开跑；术语、翻译节点、代理与运行日志都在左侧栏目里管理。

## 🐳 部署方式

### Docker

```bash
docker build -t transledger .
docker run -d --name transledger -p 62163:62163 -v transledger-data:/app/data transledger
```

或用 Compose（含数据卷持久化）：

```bash
docker compose up -d --build
curl http://localhost:62163/readyz   # 就绪探针（含 SQLite 可达）
curl http://localhost:62163/health   # 存活探针
```

### PM2

```bash
pnpm build
pm2 start ecosystem.config.cjs   # 进程名 transledger-daemon，端口 62163
pm2 logs transledger-daemon
```

### 看门狗

```bash
pnpm build
pnpm watchdog   # node dist/runtime/watchdog/watchdog.js
```

## ⚙️ 配置

全部通过环境变量注入（真实环境变量优先，见 `src/config/env.ts`）：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORT` | `62163` | 守护进程监听端口 |
| `DB_PATH` | `data/translate.sqlite` | SQLite 台账路径 |
| `LOG_PATH` / `LOG_LEVEL` | 守护进程日志路径 / 级别 | 运行日志输出 |
| `AUTH_ENABLED` | 按环境 | 是否启用登录鉴权 |
| `ADMIN_USER` / `ADMIN_PASS` | 内置默认账号 | 鉴权开启时的管理员凭据 |
| `PROXY_ENABLED` | `false` | 代理池总开关初值 |
| `TRUST_PROXY` | 按部署 | 反代可信配置 |

翻译节点、全局并发数、代理阈值等业务配置在控制台页面内维护，其中代理设置采用**待应用快照**语义：保存只写快照，下一次翻译运行开始时统一生效。

## 🗂️ 目录结构

```text
src/
  domain/          纯逻辑：文本规则、术语、状态枚举（无 IO）
  application/     应用服务：导入结算、翻译运行、调度、代理池、QA 门禁、队列
  infrastructure/  存储(SQLite)、翻译节点适配器、代理抓取、日志
  presentation/    HTTP 路由、CLI、WebSocket 推送
  runtime/         daemon 守护进程入口、watchdog
web/               控制台前端（原生 TS + Vite，深色侧栏布局）
docs/              分层文档：product / architecture / design / implementation / audits
tests/             单元与集成测试（Vitest）
config/            默认配置（config/default.json）
data/              运行时数据：台账数据库、任务侧车文件、最终产物
```

## 🛠️ 开发命令

| 命令 | 说明 |
| --- | --- |
| `pnpm dev` | 开发模式启动守护进程（tsx 直跑） |
| `pnpm build` | 构建服务端（tsc）与前端（vite → `dist-web/`） |
| `pnpm start` | 运行构建产物 `dist/runtime/daemon/server.js` |
| `pnpm lint` | ESLint + 三套 tsconfig 类型检查（main/test/web） |
| `pnpm test` | Vitest 全量测试 |
| `pnpm test:coverage` | 带覆盖率阈值的测试（CI 同款） |
| `pnpm test:e2e` | Playwright 浏览器回归（先构建并启动真实守护进程；CI 的 `e2e` job 执行，本地需安装 Chromium） |
| `pnpm cli` | 命令行运行入口（`src/presentation/cli/run.ts`） |
| `pnpm merge` | 译文合并导出工具 |

## 📚 文档地图

先从概览层入手，细节按需下钻——每个主题只有一份权威文档：

- [30 · 翻译过滤与质量门禁](docs/design/30-filtering-and-gates.md) —— 跳过规则、结构/语义/术语门禁、结算摘要
- [31 · 术语管理规则](docs/design/31-glossary-rules.md) —— 抽取、频次策略、继承补充、删除联动
- [32 · 代理池](docs/design/32-proxy-pool.md) —— 订阅刷新、健康检查、备选池与配置快照
- [33 · 翻译节点管理](docs/design/33-node-management.md) —— 翻译节点注册、调度策略、批量组装与全局并发
- [34 · 词条状态管理](docs/design/34-entry-state-management.md) —— 状态值域、转移表、版本留痕与操作面
- [完整文档索引](docs/README.md)

## 👤 作者与协议

- 作者：**monon98**
- 协议：[MIT License](LICENSE) © 2026 monon98
