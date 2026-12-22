/**
 * 守护进程路由（运维域·设置）：词条并发、日志保留期、默认目标语言、代码片段过滤、日志等级。
 * 由 ops-routes.ts 组装依赖后注册，行为与原内嵌实现保持一致。
 */

import type { FastifyInstance } from 'fastify';
import type { Storage } from '../../../../infrastructure/storage/storage.js';
import { logger, getLogLevel, setLogLevel, isLogLevel, LOG_LEVELS, logSwallowed } from '../../../../infrastructure/logging/logger.js';
import { setSetting as repoSetSetting, getSetting as repoGetSetting, isCodeSnippetFilterEnabled, setCodeSnippetFilterEnabled, getDefaultTargetLang, setDefaultTargetLang } from '../../../../infrastructure/storage/repositories/settings.js';
import { parseEntryConcurrencyInput } from '../../../../domain/nodes/node-update.js';
import { normalizeTargetLang, unsupportedTargetLangMessage } from '../../../../domain/translation/languages.js';

export interface OpsSettingsRouteDeps {
  app: FastifyInstance;
  storage: Storage;
  setSetting: (key: string, value: string) => void;
  getRetentionDays: (storage: Storage, key: string, def: number) => number;
  getEntryConcurrency: () => number;
}

export function registerOpsSettingsRoutes({ app, storage, setSetting, getRetentionDays, getEntryConcurrency }: OpsSettingsRouteDeps): void {
  app.get('/settings/entry-concurrency', async () => ({ value: getEntryConcurrency() }));
  app.post('/settings/entry-concurrency', async (req, reply) => {
    const parsed = parseEntryConcurrencyInput(req.body);
    if (!parsed.ok) {
      reply.code(400);
      return { error: parsed.error };
    }
    const v = parsed.value;
    try {
      repoSetSetting(storage.db, 'entryConcurrency', String(v));
    } catch (e) {
      logSwallowed('ops-settings-routes.ts', e);
      reply.code(500);
      return { error: 'failed to save entry concurrency' };
    }
    try { logger.info({ scope: 'settings', entryConcurrency: v }, 'entry-concurrency updated'); } catch (e) { logSwallowed('ops-settings-routes.ts', e); }
    return { ok: true, value: v };
  });
  app.get('/settings/logs', async () => ({ retentionDays: getRetentionDays(storage, 'logRetentionDays', 30) }));
  // 全局导入默认目标语言（app_settings.defaultTargetLang）：只决定以后新建/导入任务缺省语言。
  // 任务自身语言仍持久化在 tasks.target_lang，运行、重译、产物与术语翻译只跟随任务。
  app.get('/settings/target-lang', async () => ({ targetLang: getDefaultTargetLang(storage.db) }));
  app.post('/settings/target-lang', async (req, reply) => {
    const body = (req.body ?? null) as { targetLang?: unknown } | null;
    if (body === null || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).some((k) => k !== 'targetLang')) {
      reply.code(400);
      return { ok: false, error: 'targetLang must be a supported language code' };
    }
    const raw = body.targetLang;
    const targetLang = normalizeTargetLang(raw);
    if (!targetLang) {
      reply.code(400);
      return { ok: false, error: 'unsupported-target-lang', message: unsupportedTargetLangMessage(raw) };
    }
    try {
      const saved = setDefaultTargetLang(storage.db, targetLang);
      try { logger.info({ scope: 'settings', defaultTargetLang: saved }, 'default target language updated'); } catch (e) { logSwallowed('ops-settings-routes.ts', e); }
      return { ok: true, targetLang: saved };
    } catch (e) {
      logSwallowed('ops-settings-routes.ts', e);
      reply.code(500);
      return { ok: false, error: 'failed to save default target language' };
    }
  });
  // 代码片段过滤开关（全局，落 app_settings.filterCodeSnippets）：默认 true 过滤 skipReason='code' 的规则；
  // 关闭后仅放行 code 类（纯代码/符号/变量引用/着色器/样式声明等），numeric/id/command 仍照常跳过。对之后的新导入与全量校验生效。
  app.get('/settings/code-filter', async () => ({ enabled: isCodeSnippetFilterEnabled(storage.db) }));
  // 不用 Fastify schema：全局 ajv 开了 coerceTypes，会把 'no'/1/null 强转成 boolean 后才进 handler，
  // 导致非法输入被静默接受；这里只保留 handler 内的 typeof 严格校验。
  app.post('/settings/code-filter', async (req, reply) => {
    const body = (req.body ?? null) as { enabled?: unknown } | null;
    if (body === null || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).some((k) => k !== 'enabled') || typeof body.enabled !== 'boolean') {
      reply.code(400);
      return { error: 'enabled must be boolean' };
    }
    try {
      setCodeSnippetFilterEnabled(storage.db, body.enabled);
    } catch (e) {
      logSwallowed('ops-settings-routes.ts', e);
      reply.code(500);
      return { error: 'failed to save code filter setting' };
    }
    try { logger.info({ scope: 'settings', codeSnippetFilter: body.enabled }, 'code snippet filter updated'); } catch (e) { logSwallowed('ops-settings-routes.ts', e); }
    return { ok: true, enabled: isCodeSnippetFilterEnabled(storage.db) };
  });
  app.post('/settings/logs', { schema: { body: { type: 'object', required: ['retentionDays'], properties: { retentionDays: { type: 'number' } }, additionalProperties: false } } }, async (req, reply) => {
    const body = (req.body ?? null) as { retentionDays?: unknown } | null;
    const n = body?.retentionDays;
    if (typeof n !== 'number' || !Number.isFinite(n) || !Number.isInteger(n) || n < 1) {
      reply.code(400);
      return { error: 'retentionDays must be a positive integer' };
    }
    try { setSetting('logRetentionDays', String(n)); } catch (e) {
      logSwallowed('ops-settings-routes.ts', e);
      reply.code(500);
      return { error: 'failed to save log retention' };
    }
    return { ok: true, retentionDays: getRetentionDays(storage, 'logRetentionDays', 30) };
  });
  // 日志等级：落 app_settings 并即时生效（无需重启）。开发模式选 debug 记录每个操作；
  // 生产模式默认 info 只记重要日志，可按需选 error/warn/info/debug/trace/silent
  app.get('/settings/log-level', async () => ({ level: getLogLevel(), saved: repoGetSetting(storage.db, 'logLevel') ?? null, levels: [...LOG_LEVELS] }));
  app.post('/settings/log-level', { schema: { body: { type: 'object', properties: { level: { type: 'string' }, value: { type: 'string' } }, additionalProperties: false } } }, async (req, reply) => {
    const body = (req.body ?? null) as { level?: unknown; value?: unknown } | null;
    const raw = body?.level ?? body?.value;
    if (!isLogLevel(raw)) {
      reply.code(400);
      return { error: 'invalid log level' };
    }
    try { repoSetSetting(storage.db, 'logLevel', raw); } catch (e) { logSwallowed('ops-settings-routes.ts', e); }
    setLogLevel(raw);
    try { logger.warn({ scope: 'settings', logLevel: raw }, 'log level updated'); } catch (e) { logSwallowed('ops-settings-routes.ts', e); }
    return { ok: true, level: raw };
  });
}
