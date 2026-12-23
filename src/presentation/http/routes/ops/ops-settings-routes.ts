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
  app.get('/settings/entry-concurrency', { schema: { tags: ['运行维护'], summary: '查询词条并发数', description: '返回 {value}（1–200 的整数），为后续翻译批次启动时使用的生效值。' } }, async () => ({ value: getEntryConcurrency() }));
  // 刻意不声明 body schema：AJV coerceTypes 会把字符串/布尔强转成数字，绕过严格类型校验。
  app.post('/settings/entry-concurrency', { schema: { tags: ['运行维护'], summary: '设置词条并发数', description: '请求体仅允许 {value}，value 必须为 JSON 数字整数 1–200（不做取整、钳制或类型转换）；未知字段/非法类型 400。保存后立即对后续批次生效。' } }, async (req, reply) => {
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
  app.get('/settings/logs', { schema: { tags: ['运行维护'], summary: '查询日志保留期', description: '返回 {retentionDays}（整数天，默认 30），仅用于查询；设置走 POST /settings/logs。' } }, async () => ({ retentionDays: getRetentionDays(storage, 'logRetentionDays', 30) }));
  // 全局导入默认目标语言（app_settings.defaultTargetLang）：只决定以后新建/导入任务缺省语言。
  // 任务自身语言仍持久化在 tasks.target_lang，运行、重译、产物与术语翻译只跟随任务。
  app.get('/settings/target-lang', { schema: { tags: ['运行维护'], summary: '查询全局导入默认目标语言', description: '返回 {targetLang}，只影响之后新建/导入任务的缺省语言，不改已有任务。' } }, async () => ({ targetLang: getDefaultTargetLang(storage.db) }));
  // 刻意不声明 body schema：严格校验 targetLang 为支持的字符串且拒绝额外字段，不让 AJV 强转。
  app.post('/settings/target-lang', { schema: { tags: ['运行维护'], summary: '设置全局导入默认目标语言', description: '请求体仅允许 {targetLang}，值须为受支持的规范语言码（区分大小写）；成功返回 {ok:true,targetLang}，不支持返回 400 {ok:false,error:\'unsupported-target-lang\',message}。' } }, async (req, reply) => {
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
  app.get('/settings/code-filter', { schema: { tags: ['运行维护'], summary: '查询代码片段过滤开关', description: '返回 {enabled}；true 时跳过 skipReason=\'code\' 的规则，false 时放行 code 类。' } }, async () => ({ enabled: isCodeSnippetFilterEnabled(storage.db) }));
  // 不用 Fastify schema：全局 ajv 开了 coerceTypes，会把 'no'/1/null 强转成 boolean 后才进 handler，
  // 导致非法输入被静默接受；这里只保留 handler 内的 typeof 严格校验。
  app.post('/settings/code-filter', { schema: { tags: ['运行维护'], summary: '设置代码片段过滤开关', description: '请求体仅允许 {enabled}，enabled 必须为 JSON 布尔（不转换 \'no\'/1/null 等）；成功返回 {ok:true,enabled}，对之后的新导入与全量校验生效。' } }, async (req, reply) => {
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
  app.post('/settings/logs', { schema: { tags: ['运行维护'], summary: '设置日志保留期', body: { type: 'object', required: ['retentionDays'], properties: { retentionDays: { type: 'number', description: '日志保留天数，正整数；超期日志会被清理' } }, additionalProperties: false } } }, async (req, reply) => {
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
  app.get('/settings/log-level', { schema: { tags: ['运行维护'], summary: '查询日志等级', description: '返回 {level（当前生效）,saved（持久化值或 null）,levels（可选等级列表）}。' } }, async () => ({ level: getLogLevel(), saved: repoGetSetting(storage.db, 'logLevel') ?? null, levels: [...LOG_LEVELS] }));
  app.post('/settings/log-level', { schema: { tags: ['运行维护'], summary: '设置日志等级', body: { type: 'object', properties: { level: { type: 'string', description: '日志等级：trace/debug/info/warn/error/fatal/silent' }, value: { type: 'string', description: 'level 的兼容别名，与 level 二选一' } }, additionalProperties: false } } }, async (req, reply) => {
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
