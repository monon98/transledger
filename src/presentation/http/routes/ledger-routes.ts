/**
 * 守护进程路由（账本域）装配入口：注册批量操作、全量校验、查询以及单条重译/备份恢复/候选译文路由。
 * 由 routes/index.ts 的 registerRoutes 调用；各子域行为与原内嵌实现保持一致。
 */

import type { FastifyInstance } from 'fastify';
import type { Storage } from '../../../infrastructure/storage/storage.js';
import { buildNodeAdapterMap } from '../../../infrastructure/nodes/factory.js';
import { registerLedgerBatchRoutes } from './ledger/ledger-batch-routes.js';
import { registerLedgerValidateRoutes } from './ledger/ledger-validate-routes.js';
import { registerLedgerQueryRoutes } from './ledger/ledger-query-routes.js';
import { registerLedgerEntryRoutes } from './ledger/ledger-entry-routes.js';

export interface LedgerRouteDeps {
  app: FastifyInstance;
  storage: Storage;
  broadcast?: (msg: unknown) => void;
  /** 可注入的节点构造器（测试用）；默认走生产工厂。 */
  buildAdapters?: typeof buildNodeAdapterMap;
}

export function registerLedgerRoutes({ app, storage, broadcast, buildAdapters = buildNodeAdapterMap }: LedgerRouteDeps): void {
  registerLedgerBatchRoutes({ app, storage });
  registerLedgerValidateRoutes({ app, storage, ...(broadcast ? { broadcast } : {}) });
  registerLedgerQueryRoutes({ app, storage });
  registerLedgerEntryRoutes({ app, storage, buildAdapters });
}
