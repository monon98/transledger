/**
 * Presentation (HTTP): OpenAPI/Swagger 文档基础设施。
 * 仅在 API_DOCS_ENABLED 开启时注册；由 server-app 在业务路由注册前调用。
 * 各路由的 tags/summary 直接声明在路由注册处，本文件只负责生成器与 UI 装配。
 */
import { readFileSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';

export const SWAGGER_ROUTE_PREFIX = '/swagger';

const API_TAGS = [
  { name: '认证与系统', description: '登录、注销、会话、健康检查与 WebSocket 票据' },
  { name: '任务', description: '任务导入、翻译执行、进度、版本、重译与导出' },
  { name: '术语库', description: '术语查询、维护、批量翻译与冲突处理' },
  { name: '账本', description: '条目查询、批量操作、备份恢复与一致性校验' },
  { name: '运行维护', description: '产物、日志、审计与运行时设置' },
  { name: '代理池', description: '代理开关、端点、订阅与调度参数' },
  { name: '翻译节点', description: '节点列表与配置更新' },
] as const;

function packageVersion(): string {
  try {
    const raw = readFileSync(new URL('../../../package.json', import.meta.url), 'utf8');
    const parsed: { version?: unknown } = JSON.parse(raw);
    return typeof parsed.version === 'string' ? parsed.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/**
 * 注册 OpenAPI 生成器与 `/swagger` 交互页面。
 * 路由元数据与请求校验 schema 统一维护在各自的注册处。
 */
export async function registerSwagger(app: FastifyInstance): Promise<void> {
  await app.register(swagger, {
    openapi: {
      openapi: '3.0.3',
      info: {
        title: '译账台 API',
        description:
          'TransLedger（译账台）本地翻译运营面板 HTTP API。交互式文档位于 `/swagger`，原始 OpenAPI JSON 位于 `/swagger/json`。' +
          '业务接口默认需要 Bearer 认证：先调用 `POST /auth/login` 获取 token，再在 Swagger UI 中点击 Authorize 填入。',
        version: packageVersion(),
      },
      servers: [{ url: '/' }],
      components: {
        securitySchemes: {
          bearerAuth: {
            type: 'http',
            scheme: 'bearer',
            bearerFormat: 'opaque token',
            description: '通过 `POST /auth/login` 获取登录令牌，以 `Authorization: Bearer <token>` 发送。',
          },
        },
      },
      security: [{ bearerAuth: [] }],
      tags: API_TAGS.map((tag) => ({ ...tag })),
    },
  });
  await app.register(swaggerUi, {
    routePrefix: SWAGGER_ROUTE_PREFIX,
    uiConfig: {
      docExpansion: 'list',
      deepLinking: true,
      displayRequestDuration: true,
      defaultModelsExpandDepth: 1,
    },
  });
}
