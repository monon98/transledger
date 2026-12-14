// 测试隔离：vitest 启动时把 cwd 切到临时目录，让 daemon/routes 中
// 相对路径 data/tasks、data/output、data/daemon.log 都落到临时目录，
// 避免污染生产库 data/translate.sqlite 及 data/ 下的副作用文件。
// vitest 默认 pool=threads：每个测试文件在独立 worker 内执行 setup，
// afterAll 把 cwd 切回并清理临时目录（worker 内引用该 tmpRoot）。
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';

const originalCwd = process.cwd();
const tmpRoot = mkdtempSync(join(tmpdir(), 'ts-vitest-cwd-'));

afterAll(() => {
  try { process.chdir(originalCwd); } catch {}
  try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
});

process.chdir(tmpRoot);
mkdirSync(join(tmpRoot, 'data', 'tasks'), { recursive: true });
mkdirSync(join(tmpRoot, 'data', 'output'), { recursive: true });

process.env.LOG_PATH ??= join(tmpRoot, 'data', 'daemon.log');
process.env.TEST_TMP_ROOT = tmpRoot;

// 默认把 DB_PATH 指向临时库：仅当测试代码走 env 解析 DB 路径时生效；
// 现有测试多用 createStorage(临时路径) 与 setup 的 cwd 隔离兜底。
process.env.DB_PATH ??= join(tmpRoot, 'test.db');

// 钉死日志等级为 info：env 默认按 NODE_ENV 分档（test 环境默认 debug）会让读日志类
// 夹具随环境漂移、且每个 HTTP 请求都写 debug 行拖慢集成测试；需要 debug 的用例
// 应在用例内显式 setLogLevel，不要依赖环境默认。
process.env.LOG_LEVEL ??= 'info';

// 钉死内存上限基准为大值：真实采样器以进程 RSS 占上限百分比判压力，测试机负载波动
// 可能误触发高压排队导致用例时序漂移；压力门逻辑由单测以假采样源覆盖，不依赖真实水位。
process.env.TRANSLATE_MEM_LIMIT_MB ??= '8192';
