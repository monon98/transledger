/**
 * 守护进程路由（术语表域）装配入口：创建公共变更辅助、翻译节点调用层与后台任务管理器，
 * 再注册术语 CRUD/重译影响域与术语翻译域路由。
 */

import type { FastifyInstance } from 'fastify';
import type { Storage } from '../../../infrastructure/storage/storage.js';
import type { TranslationNode } from '../../../domain/translation/node-port.js';
import { createGlossaryChangeHelpers } from './glossary/glossary-change-helpers.js';
import { createGlossaryTermTranslator } from './glossary/glossary-term-translator.js';
import { createGlossaryTranslateJobManager } from './glossary/glossary-translate-jobs.js';
import { registerGlossaryCrudRoutes } from './glossary/glossary-crud-routes.js';
import { registerGlossaryTranslateRoutes } from './glossary/glossary-translate-routes.js';

export { validTermTranslation } from './glossary/glossary-term-translator.js';

export interface GlossaryRouteDeps {
  app: FastifyInstance;
  storage: Storage;
  broadcast: (msg: unknown) => void;
  runInTransaction: <T>(fn: () => T) => T;
  yieldToLoop: () => Promise<void>;
  /** 测试可注入的翻译节点适配器集合；缺省按基础设施工厂构建。 */
  buildAdapters?: () => Map<string, TranslationNode>;
  /** 单个翻译节点术语翻译超时（毫秒），默认 15000；测试可注入短超时。 */
  termTranslateTimeoutMs?: number;
  /** 单个翻译节点术语翻译最大尝试次数（含首次），默认 5，上限 5，仅对失败/超时重试。 */
  termTranslateMaxAttempts?: number;
}

export function registerGlossaryRoutes(deps: GlossaryRouteDeps): void {
  const { app, storage, broadcast, runInTransaction, yieldToLoop, buildAdapters, termTranslateTimeoutMs, termTranslateMaxAttempts } = deps;
  const helpers = createGlossaryChangeHelpers(storage);
  const translator = createGlossaryTermTranslator({ storage, buildAdapters, termTranslateTimeoutMs, termTranslateMaxAttempts });
  const jobs = createGlossaryTranslateJobManager({ storage, broadcast, audit: helpers.auditGlossary });
  registerGlossaryCrudRoutes({ app, storage, broadcast, runInTransaction, yieldToLoop, helpers, translator });
  registerGlossaryTranslateRoutes({ app, storage, broadcast, helpers, translator, jobs });
}
