import { CheckpointPayloadSchema } from '../../../infrastructure/storage/checkpoint.js';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import type { Storage } from '../../../infrastructure/storage/storage.js';
import type { Logger } from 'pino';
import { listTasksFiltered, getTaskStatus, getTaskNameRow, getTaskTargetLang, setTaskStatusFrom, markTaskPendingDelete, deleteTask } from '../../../infrastructure/storage/repositories/tasks.js';
import { DEFAULT_TARGET_LANG, normalizeTargetLang } from '../../../domain/translation/languages.js';
import { countLedgerByTask, countLedgerAggregatesByTasks, countLedgerDoneByTask, countLedgerDoneAltByTask, countDistinctLedgerIdxByTask, countLedgerByOrigin, countLedgerVersionStates, getLedgerSource, getLedgerTargetNode, listLedgerExportRows, listLedgerExportRowsForDelete, iterateLedgerExportRowsSorted, listLedgerVersionRows, listLedgerVersionRowsByStates, listLedgerVersionRowsPaged, listRetranslateMarked, listFailedLedgerRows, markLedgerRetranslate, resetLedgerTargetForRetry, applySelectedVersionToLedger, deleteLedgerByTask, keepOriginalLedgerEntry, getLedgerExportFingerprint } from '../../../infrastructure/storage/repositories/ledger.js';
import { insertEntryVersion, getSelectedVersionTarget, getLatestVersionTarget, getVersionTargetsByIdxs, listEntryVersionsByTask, listEntryVersionsByTaskIdxs, getEntryVersionById, countEntryVersions, clearSelectedByIdx, deleteEntryVersionsByIdx, deleteEntryVersionsByTask } from '../../../infrastructure/storage/repositories/versions.js';
import { listEntryBackupsByTaskIdxs, saveEntryBackup, deleteEntryBackupsByTask } from '../../../infrastructure/storage/repositories/entry-backups.js';
import { countQueueByTask, listPendingQueueIdx, insertQueueOrIgnoreForRetranslate, insertQueuePending, updateQueuePendingAvoid, deleteQueueByTask, deleteQueueEntry, deleteQueueByStatus } from '../../../infrastructure/storage/repositories/queue.js';
import { getCheckpoint, deleteCheckpointByTask } from '../../../infrastructure/storage/repositories/checkpoint.js';
import { upsertArtifact, getArtifactByTaskAndFileName } from '../../../infrastructure/storage/repositories/artifacts.js';
import { deleteGlossaryByTask } from '../../../infrastructure/storage/repositories/glossary.js';
import { isTxtTemplate, renderTxt, renderTxtFromEntries } from '../../../application/format/txt.js';
import { isZipManifest, renderZipFiles, buildZipBuffer, renderJsonSkeletonText, type ZipManifest, type ZipFileRecord } from '../../../application/format/zip.js';
import { writeSourceSortedExportJson } from '../../../application/format/export-json.js';
import { readFileSync, createReadStream, existsSync, statSync } from 'node:fs';
import { join as pathJoin, basename as pathBasename } from 'node:path';
import { ENTRY_STATES } from '../../../domain/translation/api-schemas.js';
import { insertAudit } from '../../../infrastructure/storage/repositories/audit.js';
import { randomUUID } from 'node:crypto';
import { logSwallowed } from '../../../infrastructure/logging/logger.js';

type SqlVal = string | number | bigint | null | Uint8Array;
type Row = Record<string, unknown>;

export interface TasksRouteDeps {
  app: FastifyInstance;
  storage: Storage;
  broadcast: (msg: unknown) => void;
  log: Logger;
  sanitizeName: (value: unknown) => string;
  errMsg: (e: unknown) => string;
  rowCount: (v: unknown) => number;
  runStats: Map<string, { inFlight: number; cap: number; totalSlots: number; byNode: Record<string, number> }>;
  taskStopFlags: Map<string, 'paused' | 'cancelled'>;
  runningTasks: Set<string>;
  importingTasks: Set<string>;
  cancelledImports: Set<string>;
  getTermAnalysisState: (id: string) => { complete: boolean; skipped: boolean; terms: number; error: string | null };
  getRetentionDays: (storage: Storage, key: string, def: number) => number;
}

export const registerTasksRoutes = (ctx: TasksRouteDeps): void => {
  const {
    app, storage, broadcast, log, sanitizeName, errMsg, rowCount,
    runStats, taskStopFlags, runningTasks, importingTasks, cancelledImports,
    getTermAnalysisState, getRetentionDays,
  } = ctx;

  // /tasks 聚合短时缓存（1.5s）：前端轮询/多页并发会反复打同一 GROUP BY 聚合；只缓存计数部分，
  // 进行中状态（inFlight/nodeCounts）仍每次实时计算，不受缓存影响。
  let aggCache: { at: number; key: string; map: ReturnType<typeof countLedgerAggregatesByTasks> } | null = null;
  const getAggregates = (ids: string[]) => {
    const key = ids.join('\u0001');
    const now = Date.now();
    if (aggCache && aggCache.key === key && now - aggCache.at < 1500) return aggCache.map;
    const map = countLedgerAggregatesByTasks(storage.db, ids);
    aggCache = { at: now, key, map };
    return map;
  };

    app.get('/tasks', { schema: { querystring: { type: 'object', properties: { excludePendingDelete: { type: 'string' }, status: { type: 'string' } } } } }, async (req: FastifyRequest<{ Querystring: { excludePendingDelete?: string; status?: string } }>) => {
      const excludePendingDelete = req.query?.excludePendingDelete === 'true' || req.query?.excludePendingDelete === '1';
      const status = req.query?.status;
      const tasks = listTasksFiltered(storage.db, { excludePendingDelete, status });
      // 单条 GROUP BY 聚合替代逐任务多次 COUNT（口径不变，见 countLedgerAggregatesByTasks）
      const aggregates = getAggregates(tasks.map((t) => t.id));
      return tasks.map((t) => {
        const agg = aggregates.get(t.id);
        const total = agg?.total ?? 0;
        const done = agg?.done ?? 0;
        const st = runStats.get(t.id);
        return { ...t, targetLang: normalizeTargetLang(t.target_lang) ?? DEFAULT_TARGET_LANG, progress: total ? `${done}/${total}` : '0/0', noTranslation: agg?.noTranslation ?? 0, needsRetranslate: agg?.needsRetranslate ?? 0, pendingSelection: agg?.pendingSelection ?? 0, retranslateTotal: agg?.retranslateTotal ?? 0, retranslateDone: agg?.retranslateDone ?? 0, stateCounts: agg?.stateCounts ?? {}, runStartedAt: t.run_started_at ?? null, runFinishedAt: t.run_finished_at ?? null, runDurationMs: t.run_started_at ? ((t.run_finished_at ?? Date.now()) - t.run_started_at) : null, ...(st ? { inFlight: st.inFlight, cap: st.cap, totalSlots: st.totalSlots, activeNodes: Object.keys(st.byNode).filter((k) => (st.byNode[k] ?? 0) > 0), nodeCounts: { ...st.byNode } } : {}) };
      });
    });

    // 导出格式：{原文: 译文} 映射对象（按 idx 顺序构建，同原文后写覆盖先写；无原文的行跳过）
    type ExportRow = { idx?: unknown; source?: unknown; target?: unknown; state?: unknown; origin?: unknown };
    const buildExportMap = (rows: ExportRow[]): Record<string, string> => {
      const map: Record<string, string> = {};
      for (const r of rows) {
        if (!r.source || !r.target || r.state === 'untranslated' || r.state === 'failed') continue;
        // no_translation、kept_original、retranslated（待选择）也导出（target=原文）
        map[String(r.source)] = String(r.target);
      }
      return map;
    };

    // 普通 JSON 保形：清单 format=json 时按源骨架模板回填（与 ZIP 内 JSON 同一渲染）
    const readJsonSkeleton = async (taskId: string): Promise<{ kind: 'json-array' | 'json-map'; text: string; name: string } | null> => {
      try {
        const fsP = await import('node:fs/promises');
        const man = JSON.parse(await fsP.readFile(`data/tasks/${taskId}/manifest.json`, 'utf-8')) as { format?: unknown; files?: Array<{ kind?: unknown; skeletonFile?: unknown; name?: unknown }> };
        const rec = man.format === 'json' && Array.isArray(man.files) ? man.files[0] : undefined;
        if (!rec || (rec.kind !== 'json-array' && rec.kind !== 'json-map') || typeof rec.skeletonFile !== 'string') return null;
        const text = await fsP.readFile(pathJoin('data', 'tasks', taskId, pathBasename(rec.skeletonFile)), 'utf-8');
        return { kind: rec.kind, text, name: typeof rec.name === 'string' && rec.name ? rec.name : `${taskId}.json` };
      } catch { return null; }
    };

    app.get('/tasks/:id/export', { schema: { params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } }, querystring: { type: 'object', properties: { format: { type: 'string' } } } } }, async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {

      const id = sanitizeName(req.params?.id);
      const rows = listLedgerExportRows(storage.db, id);
      // 版本选择：整批预载选中/最新版本映射（替代逐行两次同步查询）；
      // 待选择（retranslated）/需重译未采纳时一律以源文展示，不用任何版本行
      const exportTargets = getVersionTargetsByIdxs(storage.db, id, rows.map((r) => Number(r.idx ?? 0)));
      const resolveTarget = (idx: number, fallback: string, state?: string, source?: string) => {
        if (state === 'retranslated' || state === 'needs_retranslate') return source ?? fallback;
        const sel = exportTargets.selected.get(idx);
        if (sel) return String(sel);
        const latest = exportTargets.latest.get(idx);
        if (latest) return String(latest);
        return fallback;
      };
      // 产物指纹：与已存产物指纹一致时直接流式下载已存文件，跳过重渲染/重打包（重复下载不再重新生成）
      const exportFp = getLedgerExportFingerprint(storage.db, id);
      const serveCachedArtifact = (fileName: string, filePath: string): boolean => {
        try {
          const art = getArtifactByTaskAndFileName(storage.db, id, fileName);
          if (!art?.fingerprint || art.fingerprint !== exportFp) return false;
          return existsSync(filePath);
        } catch { return false; }
      };
      // txt 导出（?format=txt，旧值 rvpacker-txt 仍可读）：按存储结构分发——
      // 有导入模板则按模板逐行渲染（raw 行原样、词条行保留原文首段+台账译文，
      // 分隔符取模板 separator 即 txt-|||.txt-<#>)；无模板则按 idx 从台账渲染原文<#>译文
      const exportFormat = (req.query as { format?: unknown } | undefined)?.format;
      // 未指定 format 时按原始产物结构分发：有导入模板（txt 源）→ txt；否则 JSON
      let effectiveFormat = exportFormat;
      if (!effectiveFormat) {
        try { const fsPromises0 = await import('node:fs/promises'); await fsPromises0.access(`data/tasks/${id}.rvpacker.json`); effectiveFormat = 'txt'; } catch (e) { logSwallowed('tasks-routes.ts', e); }
      }
      // zip 导出：清单存在（或显式 ?format=zip）时按清单逐文件渲染重打包
      let zipManifest: ZipManifest | null = null;
      try {
        const fsM = await import('node:fs/promises');
        const rawM = await fsM.readFile(`data/tasks/${id}/manifest.json`, 'utf-8');
        const parsedM: unknown = JSON.parse(rawM);
        if (isZipManifest(parsedM)) zipManifest = parsedM;
      } catch (e) { logSwallowed('tasks-routes.ts', e); }
      if (effectiveFormat === 'zip' || (!effectiveFormat && zipManifest)) {
        if (!zipManifest) return reply.code(404).send({ error: 'zip manifest not found' });
        const zipFileName = `${id}.zip`;
        const zipPath = `data/output/${id}.zip`;
        if (serveCachedArtifact(zipFileName, zipPath)) {
          reply.header('Content-Disposition', `attachment; filename="${id}.zip"`);
          try { reply.header('Content-Length', String(statSync(zipPath).size)); } catch (e) { logSwallowed('tasks-routes.ts', e); }
          return reply.type('application/zip').send(createReadStream(zipPath));
        }
        const targets = new Map<number, string>();
        for (const r of rows) {
          if (!r.target || r.state === 'untranslated' || r.state === 'failed') continue;
          targets.set(Number(r.idx ?? 0), String(resolveTarget(Number(r.idx ?? 0), String(r.target ?? ''), String(r.state ?? ''), String(r.source ?? r.target ?? ''))));
        }
        const rendered = renderZipFiles(zipManifest, (rec: ZipFileRecord) => {
          const fn = rec.templateFile ?? rec.skeletonFile;
          if (!fn) throw new Error(`清单缺少数据文件：${rec.name}`);
          const rawData = readFileSync(pathJoin('data', 'tasks', id, fn), 'utf-8');
          // JSON 清单骨架为源文件原文（模板回填保格式/键序），以字符串交给渲染层；txt 模板仍为模板 JSON。
          return (rec.kind === 'json-array' || rec.kind === 'json-map') ? rawData : JSON.parse(rawData);
        }, targets);
        // 跳过文件按原路径、原始字节拼回导出包，保证整包完整还原。
        const allRendered = [...rendered];
        for (const skip of zipManifest.skippedFiles ?? []) {
          if (!skip.dataFile) continue;
          const data = readFileSync(pathJoin('data', 'tasks', id, pathBasename(skip.dataFile)));
          allRendered.push({ name: skip.name, data });
        }
        const buf = buildZipBuffer(allRendered);
        try {
          const fsPromises = await import('node:fs/promises');
          await fsPromises.mkdir('data/output', { recursive: true });
          await fsPromises.writeFile(`data/output/${id}.zip`, buf);
          try {
            const stat = await fsPromises.stat(`data/output/${id}.zip`);
            const retentionDays = getRetentionDays(storage, 'artifactRetentionDays', 7);
            const now = Date.now();
            const taskRow = getTaskNameRow(storage.db, id);
            upsertArtifact(storage.db, { id: `artifact-${id}-zip`, taskId: id, taskName: String(taskRow?.name ?? taskRow?.display_name ?? id), fileName: `${id}.zip`, filePath: `data/output/${id}.zip`, kind: 'final', targetLang: normalizeTargetLang(getTaskTargetLang(storage.db, id)) ?? DEFAULT_TARGET_LANG, sizeBytes: stat.size, sourceFileName: `${id}.zip`, createdAt: now, expiresAt: now + retentionDays * 86400000, deletedAt: null });
          } catch (e) { logSwallowed('tasks-routes.ts', e); }
        } catch (e) { logSwallowed('tasks-routes.ts', e); }
        reply.header('Content-Disposition', `attachment; filename="${id}.zip"`);
        return reply.type('application/zip').send(buf);
      }
      if (effectiveFormat === 'txt' || effectiveFormat === 'rvpacker-txt') {
        const txtFileName = `${id}.txt`;
        const txtPath = `data/output/${id}.txt`;
        if (serveCachedArtifact(txtFileName, txtPath)) {
          reply.header('Content-Disposition', `attachment; filename="${id}.txt"`);
          try { reply.header('Content-Length', String(statSync(txtPath).size)); } catch (e) { logSwallowed('tasks-routes.ts', e); }
          return reply.type('text/plain; charset=utf-8').send(createReadStream(txtPath));
        }
        const targets = new Map<number, string>();
        for (const r of rows) {
          if (!r.target || r.state === 'untranslated' || r.state === 'failed') continue;
          targets.set(Number(r.idx ?? 0), String(resolveTarget(Number(r.idx ?? 0), String(r.target ?? ''), String(r.state ?? ''), String(r.source ?? r.target ?? ''))));
        }
        let text: string | null = null;
        try {
          const fsPromises = await import('node:fs/promises');
          const raw = await fsPromises.readFile(`data/tasks/${id}.rvpacker.json`, 'utf-8');
          const parsed: unknown = JSON.parse(raw);
          if (isTxtTemplate(parsed)) text = renderTxt(parsed, targets);
        } catch (e) { logSwallowed('tasks-routes.ts', e); }
        if (text === null) {
          text = renderTxtFromEntries(rows.filter((r) => r.source && r.state !== 'untranslated' && r.state !== 'failed').map((r) => ({ idx: Number(r.idx ?? 0), source: String(r.source ?? ''), target: targets.get(Number(r.idx ?? 0)) ?? '' })));
        }
        try {
          const fsPromises = await import('node:fs/promises');
          await fsPromises.mkdir('data/output', { recursive: true });
          await fsPromises.writeFile(`data/output/${id}.txt`, text);
          try {
            const stat = await fsPromises.stat(`data/output/${id}.txt`);
            const retentionDays = getRetentionDays(storage, 'artifactRetentionDays', 7);
            const now = Date.now();
            const taskRow = getTaskNameRow(storage.db, id);
            upsertArtifact(storage.db, { id: `artifact-${id}-rvpacker`, taskId: id, taskName: String(taskRow?.name ?? taskRow?.display_name ?? id), fileName: `${id}.txt`, filePath: `data/output/${id}.txt`, kind: 'final', targetLang: normalizeTargetLang(getTaskTargetLang(storage.db, id)) ?? DEFAULT_TARGET_LANG, sizeBytes: stat.size, sourceFileName: `${id}.txt`, createdAt: now, expiresAt: now + retentionDays * 86400000, deletedAt: null, fingerprint: exportFp });
          } catch (e) { logSwallowed('tasks-routes.ts', e); }
        } catch (e) { logSwallowed('tasks-routes.ts', e); }
        reply.header('Content-Disposition', `attachment; filename="${id}.txt"`);
        return reply.type('text/plain; charset=utf-8').send(text);
      }
      const shaped = (!effectiveFormat || effectiveFormat === 'json') ? await readJsonSkeleton(id) : null;
      if (shaped) {
        const shapedFileName = `${id}.json`;
        const shapedPath = `data/output/${id}.json`;
        if (serveCachedArtifact(shapedFileName, shapedPath)) {
          reply.header('Content-Type', 'application/json');
          reply.header('Content-Disposition', `attachment; filename="${shaped.name.replace(/["\r\n]/g, '')}"`);
          try { reply.header('Content-Length', String(statSync(shapedPath).size)); } catch (e) { logSwallowed('tasks-routes.ts', e); }
          return reply.send(createReadStream(shapedPath));
        }
        const stargets = new Map<number, string>();
        for (const r of rows) {
          if (!r.target || r.state === 'untranslated' || r.state === 'failed') continue;
          stargets.set(Number(r.idx ?? 0), String(resolveTarget(Number(r.idx ?? 0), String(r.target ?? ''), String(r.state ?? ''), String(r.source ?? r.target ?? ''))));
        }
        const stext = renderJsonSkeletonText(shaped.kind, shaped.text, stargets);
        try {
          const fsPromises = await import('node:fs/promises');
          await fsPromises.mkdir('data/output', { recursive: true });
          await fsPromises.writeFile(`data/output/${id}.json`, stext);
          try {
            const stat = await fsPromises.stat(`data/output/${id}.json`);
            const retentionDays = getRetentionDays(storage, 'artifactRetentionDays', 7);
            const now = Date.now();
            const taskRow = getTaskNameRow(storage.db, id);
            upsertArtifact(storage.db, { id: `artifact-${id}`, taskId: id, taskName: String(taskRow?.name ?? taskRow?.display_name ?? id), fileName: `${id}.json`, filePath: `data/output/${id}.json`, kind: 'final', targetLang: normalizeTargetLang(getTaskTargetLang(storage.db, id)) ?? DEFAULT_TARGET_LANG, sizeBytes: stat.size, sourceFileName: `${id}.json`, createdAt: now, expiresAt: now + retentionDays * 86400000, deletedAt: null, fingerprint: exportFp });
          } catch (e) { logSwallowed('tasks-routes.ts', e); }
        } catch (e) { logSwallowed('tasks-routes.ts', e); }
        reply.header('Content-Type', 'application/json');
        reply.header('Content-Disposition', `attachment; filename="${shaped.name.replace(/["\r\n]/g, '')}"`);
        return reply.send(stext);
      }
      const plainFileName = `${id}.json`;
      const plainPath = `data/output/${id}.json`;
      if (serveCachedArtifact(plainFileName, plainPath)) {
        reply.header('Content-Type', 'application/json');
        reply.header('Content-Disposition', `attachment; filename="${id}.json"`);
        try { reply.header('Content-Length', String(statSync(plainPath).size)); } catch (e) { logSwallowed('tasks-routes.ts', e); }
        return reply.send(createReadStream(plainPath));
      }
      // 流式写盘：SQL 按 source 字典序迭代 + 分片写，避免全量映射对象与整串序列化尖峰（键序为 source 字典序）
      let streamOk = false;
      try {
        const fsPromises = await import('node:fs/promises');
        await fsPromises.mkdir('data/output', { recursive: true });
        await writeSourceSortedExportJson(plainPath, iterateLedgerExportRowsSorted(storage.db, id), (r) => {
          if (!r.target || r.state === 'untranslated' || r.state === 'failed') return null;
          const resolved = resolveTarget(Number(r.idx ?? 0), String(r.target ?? ''), String(r.state ?? ''), String(r.source ?? r.target ?? ''));
          return resolved ? String(resolved) : null;
        });
        streamOk = true;
        // 登记产物记录（与删除路径共用同一 artifact-${id}/${id}.json，重复下载指纹命中时直接复用该文件）
        try {
          const stat = await fsPromises.stat(`data/output/${id}.json`);
          const retentionDays = getRetentionDays(storage, 'artifactRetentionDays', 7);
          const now = Date.now();
          const taskRow = getTaskNameRow(storage.db, id);
          upsertArtifact(storage.db, { id: `artifact-${id}`, taskId: id, taskName: String(taskRow?.name ?? taskRow?.display_name ?? id), fileName: `${id}.json`, filePath: `data/output/${id}.json`, kind: 'final', targetLang: normalizeTargetLang(getTaskTargetLang(storage.db, id)) ?? DEFAULT_TARGET_LANG, sizeBytes: stat.size, sourceFileName: `${id}.json`, createdAt: now, expiresAt: now + retentionDays * 86400000, deletedAt: null, fingerprint: exportFp });
        } catch (e) { logSwallowed('tasks-routes.ts', e); }
      } catch (e) { logSwallowed('tasks-routes.ts', e); }
      try {
        reply.header('Content-Type', 'application/json');
        reply.header('Content-Disposition', `attachment; filename="${id}.json"`);
        if (streamOk) { try { reply.header('Content-Length', String(statSync(plainPath).size)); } catch (e) { logSwallowed('tasks-routes.ts', e); } }
      } catch (e) { logSwallowed('tasks-routes.ts', e); }
      // 流式写盘失败兜底：返回内存映射（与旧行为一致）
      if (!streamOk) {
        return buildExportMap(rows.filter((r) => r.target && r.state !== 'untranslated' && r.state !== 'failed').map((r) => ({ ...r, target: resolveTarget(Number(r.idx ?? 0), String(r.target ?? ''), String(r.state ?? ''), String(r.source ?? r.target ?? '')) })));
      }
      return reply.send(createReadStream(plainPath));
    });

    app.get('/tasks/:id/progress', { schema: { params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } } } }, async (req: FastifyRequest<{ Params: { id: string } }>) => {
      const id = sanitizeName(req.params?.id);
      let stage = 'none', data: unknown = null;
      try { const r = getCheckpoint(storage.db, id); if (r) { stage = String(r.stage ?? 'none'); try { if (r.data != null) { const parsed = CheckpointPayloadSchema.safeParse(JSON.parse(String(r.data))); if (parsed.success) data = parsed.data; } } catch (e) { logSwallowed('tasks-routes.ts', e); } } } catch (e) { logSwallowed('tasks-routes.ts', e); }
      let done = 0, total = 0;
      try { done = countLedgerDoneAltByTask(storage.db, id); } catch (e) { logSwallowed('tasks-routes.ts', e); }
      try { total = countQueueByTask(storage.db, id); if (!total) total = countLedgerByTask(storage.db, id); } catch (e) { logSwallowed('tasks-routes.ts', e); }
      // total = ledger entries count (entries not stored in JSON file)
      try {
        const c = countDistinctLedgerIdxByTask(storage.db, id);
        if (c > 0) total = c;
      } catch (e) { logSwallowed('tasks-routes.ts', e); }
      let noTranslation = 0;
      let stateCounts: Record<string, number> = {};
      try {
        const agg = countLedgerAggregatesByTasks(storage.db, [id]).get(id);
        noTranslation = agg?.noTranslation ?? 0;
        stateCounts = agg?.stateCounts ?? {};
      } catch (e) { logSwallowed('tasks-routes.ts', e); }
      const st = runStats.get(id);
      return { stage, data, done, total, noTranslation, stateCounts, terms: getTermAnalysisState(id), ...(st ? { runStats: st } : {}) };
    });

    app.post('/tasks/:id/retry-failed', { schema: { params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } } } }, async (req: FastifyRequest<{ Params: { id: string } }>) => {
      const id = sanitizeName(req.params?.id);
      const curStatus = getTaskStatus(storage.db, id);
      const cur = curStatus !== undefined ? { status: curStatus } : undefined;
      if (!cur) return { ok: false, error: 'not found' };
      if (runningTasks.has(id) || importingTasks.has(id)) return { ok: false, error: importingTasks.has(id) ? 'importing' : 'already running' };
      if (!['failed', 'done', 'pending', 'paused'].includes(cur.status)) {
        return { ok: false, error: 'invalid-task-state', message: '当前任务状态不能重新翻译失败词条' };
      }
      // 重置失败队列条目为 pending，并删除其失败台账，以便重新翻译
      // 改为：读取 ledger state='failed' 的行，重置为 untranslated 并入队
      const failedRows = listFailedLedgerRows(storage.db, id);
      for (const r of failedRows) {
        try {
          if (r.target) {
            insertEntryVersion(storage.db, { taskId: id, idx: r.idx, target: String(r.target), nodeId: null, selected: 0, createdAt: Date.now() });
          }
        } catch (e) { logSwallowed('tasks-routes.ts', e); }
        // 重置 ledger 为 untranslated（旧译文已落版本行）
        resetLedgerTargetForRetry(storage.db, id, r.idx);
        // 入队
        insertQueuePending(storage.db, { taskId: id, idx: r.idx, sourceHash: String(r.source_hash ?? ''), preferredNode: null, priority: 0 });
      }
      // 清理旧库残留的 failed 队列行（新模型 queue 只用 pending/claimed）
      try { deleteQueueByStatus(storage.db, id, 'failed'); } catch (e) { logSwallowed('tasks-routes.ts', e); }
      try { deleteQueueByStatus(storage.db, id, 'done'); } catch (e) { logSwallowed('tasks-routes.ts', e); }
      setTaskStatusFrom(storage.db, id, 'pending', Date.now(), ['failed', 'done', 'pending', 'paused']);
      broadcast({ type: 'task-retry', id });
      return { ok: true, count: failedRows.length };
    });

    app.post('/tasks/:id/retranslate-marked', { schema: { params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } }, querystring: { type: 'object', properties: { managed: { type: 'string' } } } } }, async (req: FastifyRequest<{ Params: { id: string } }>) => {
      const id = sanitizeName(req.params?.id);
      const curStatus = getTaskStatus(storage.db, id);
      const cur = curStatus !== undefined ? { status: curStatus } : undefined;
      if (!cur) return { ok: false, error: 'not found' };
      if (runningTasks.has(id) || importingTasks.has(id)) return { ok: false, error: importingTasks.has(id) ? 'importing' : 'already running' };
      if (!['failed', 'done', 'pending', 'paused'].includes(cur.status)) {
        return { ok: false, error: 'invalid-task-state', message: '当前任务状态不能发起重译' };
      }
      const rows = listRetranslateMarked(storage.db, id);
      const idxs = rows.map((r) => r.idx);
      if (idxs.length === 0) return { ok: true, count: 0, message: 'no marked entries' };
      for (const r of rows) {
        // 重译标记只清候选版本行，旧译文备份保存在 entry_backups（保留原文路径生成），不重复保存
        // 保留 source 字段，仅重置 target，避免原文丢失
        // 复用/导入翻译完成词条从未入队，先补 queue 行（否则 UPDATE 影响0行、/run 无 pending 可领直接停止）
        try { insertQueueOrIgnoreForRetranslate(storage.db, { taskId: id, idx: r.idx, sourceHash: String(r.source_hash ?? ''), avoidNode: r.node_id != null ? String(r.node_id) : null }); } catch (e) { logSwallowed('tasks-routes.ts', e); }
         updateQueuePendingAvoid(storage.db, { taskId: id, idx: r.idx, avoidNode: r.node_id != null ? String(r.node_id) : null });
        // 设为需重译状态
        try { markLedgerRetranslate(storage.db, id, r.idx); } catch (e) { logSwallowed('tasks-routes.ts', e); }
      }
      setTaskStatusFrom(storage.db, id, 'pending', Date.now(), ['failed', 'done', 'pending', 'paused']);
      broadcast({ type: 'task-retranslate', id, count: idxs.length });
      return { ok: true, count: idxs.length };
    });

    // 版本管理：列出任务各词条的翻译版本（前后对比）
    app.get('/tasks/:id/versions', { schema: { params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } }, querystring: { type: 'object', properties: { managed: { type: 'string' }, includePendingDelete: { type: 'string' }, paged: { type: 'string' }, page: { type: 'string' }, pageSize: { type: 'string' } } } } }, async (req: FastifyRequest<{ Params: { id: string }; Querystring: { managed?: string; paged?: string; page?: string; pageSize?: string } }>) => {
      const id = sanitizeName(req.params?.id);
      const managed = req.query?.managed === '1' || req.query?.managed === 'true';
      const q = req.query;
      const paged = q.paged === '1' || q.paged === 'true';
      const pageSize = Math.min(500, Math.max(1, Number(q.pageSize ?? 100) || 100));
      const page = Math.max(1, Number(q.page ?? 1) || 1);
      const managedStates = managed ? ['retranslated', 'needs_retranslate'] : null;
      const stateCounts = managed ? countLedgerVersionStates(storage.db, id, ['retranslated', 'needs_retranslate']) : null;
      let ledgerRows: ReturnType<typeof listLedgerVersionRows>;
      let pagedTotal: number | null = null;
      if (paged) { const r = listLedgerVersionRowsPaged(storage.db, id, managedStates, (page - 1) * pageSize, pageSize, managed); ledgerRows = r.rows; pagedTotal = r.total; }
      else if (managed) ledgerRows = listLedgerVersionRowsByStates(storage.db, id, ['retranslated', 'needs_retranslate']);
      else ledgerRows = listLedgerVersionRows(storage.db, id);
      const versions = listEntryVersionsByTaskIdxs(storage.db, id, ledgerRows.map((r) => r.idx));
      const backups = listEntryBackupsByTaskIdxs(storage.db, id, ledgerRows.map((r) => r.idx));
      type VersionRow = { id: unknown; idx: number; target?: unknown; node_id?: unknown; selected?: unknown; created_at?: unknown };
      const byIdx = new Map<number, VersionRow[]>();
      for (const v of versions) {
        if (!byIdx.has(v.idx)) byIdx.set(v.idx, []);
        byIdx.get(v.idx)!.push(v);
      }
      let entries = ledgerRows.map((r) => {
        const vs = byIdx.get(r.idx) ?? [];
        // 默认选中：selected=1 的版本；否则最新版本
        const selected = vs.find((v) => v.selected === 1) || (vs.length ? vs[vs.length - 1] : null);
        return {
          idx: r.idx,
          source: r.source,
          currentTarget: r.target,
          state: r.state,
          stateReason: r.state_reason ?? null,
          error: r.error ?? null,
          versions: vs,
          selectedVersionId: selected ? selected.id : null,
          selectedTarget: selected ? selected.target : r.target,
          backupTarget: backups.get(Number(r.idx))?.target ?? null,
        };
      });
      // 重译管理：只展示待选择（retranslated）与需重译词条；已采纳的translated不再出现
      if (managed) {
        entries = entries.filter((e) => e.state === 'retranslated' || e.state === 'needs_retranslate');
      }
      const countsField = stateCounts ? { stateCounts } : {};
      if (pagedTotal !== null) return { entries, total: pagedTotal, page, pageSize, ...countsField };
      return { entries, ...countsField };
    });

    // 重译管理：仅返回待选择（retranslated）与需重译词条
    app.get('/tasks/:id/retranslate-entries', { schema: { params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } }, querystring: { type: 'object', properties: { includePendingDelete: { type: 'string' } } } } }, async (req: FastifyRequest<{ Params: { id: string }; Querystring: { includePendingDelete?: string } }>) => {
      const id = sanitizeName(req.params?.id);
      const includePendingDelete = req.query?.includePendingDelete === 'true' || req.query?.includePendingDelete === '1';
      try {
        const taskStatus = getTaskStatus(storage.db, id);
        const task = taskStatus !== undefined ? { status: taskStatus } : undefined;
        if (!includePendingDelete && (task?.status === 'pending_delete' || !task)) return { entries: [] };
      } catch (e) { logSwallowed('tasks-routes.ts', e); }
      const ledgerRows = listLedgerVersionRowsByStates(storage.db, id, ['retranslated', 'needs_retranslate']);
      const versions = listEntryVersionsByTaskIdxs(storage.db, id, ledgerRows.map((r) => r.idx));
      const backups = listEntryBackupsByTaskIdxs(storage.db, id, ledgerRows.map((r) => r.idx));
      type VersionRow = { id: unknown; idx: number; target?: unknown; node_id?: unknown; selected?: unknown; created_at?: unknown };
      const byIdx = new Map<number, VersionRow[]>();
      for (const v of versions) {
        if (!byIdx.has(v.idx)) byIdx.set(v.idx, []);
        byIdx.get(v.idx)!.push(v);
      }
      const entries = ledgerRows
        .map((r) => {
          const vs = byIdx.get(r.idx) ?? [];
          return {
            idx: r.idx,
            source: r.source,
            currentTarget: r.target,
            state: r.state,
            stateReason: r.state_reason ?? null,
            error: r.error ?? null,
            versionCount: vs.length,
            versions: vs,
            backupTarget: backups.get(Number(r.idx))?.target ?? null,
          };
        })
        .filter((e) => e.state === 'retranslated' || e.state === 'needs_retranslate');
      return { entries };
    });

    // 选择某个版本：替换当前译文、清除全部版本记录、去掉需重译标识
    app.post('/tasks/:id/versions/:versionId/select', { schema: { params: { type: 'object', required: ['id', 'versionId'], properties: { id: { type: 'string' }, versionId: { type: 'string' } } } } }, async (req: FastifyRequest<{ Params: { id: string; versionId: string } }>) => {
      const { id, versionId } = req.params;
      const v = getEntryVersionById(storage.db, Number(versionId), id);
      if (!v) return { ok: false, error: 'version not found' };
      // 选版即采纳：落 translated（待选择/需重译/首译任一版本选择后均为翻译完成）；选版本后删队列行防再领取
      const newState = 'translated';
      const priorNode = getLedgerTargetNode(storage.db, id, v.idx);
      const sourceRow = getLedgerSource(storage.db, id, v.idx);
      const priorTarget = priorNode?.target != null ? String(priorNode.target) : '';
      const nextTarget = v.target != null ? String(v.target) : null;
      const source = String(sourceRow?.source ?? '');
      let backupSaved = false;
      if (priorTarget && priorTarget !== source && priorTarget !== String(nextTarget ?? '')) {
        const priorNodeId = priorNode?.node_id != null && String(priorNode.node_id).trim() ? String(priorNode.node_id) : 'manual';
        saveEntryBackup(storage.db, { taskId: id, idx: v.idx, target: priorTarget, nodeId: priorNodeId, createdAt: Date.now() });
        backupSaved = true;
      }
      const selectedNodeId = v.node_id != null && String(v.node_id).trim() ? String(v.node_id) : 'manual';
      applySelectedVersionToLedger(storage.db, id, v.idx, nextTarget, newState as typeof ENTRY_STATES[number], selectedNodeId);
      try { deleteQueueEntry(storage.db, id, v.idx); } catch (e) { logSwallowed('tasks-routes.ts', e); }
      // 统一口径：采纳即清除全部版本记录（所选译文已落 ledger，版本行只为待选择候选存在）
      deleteEntryVersionsByIdx(storage.db, id, v.idx);
      // 人工选版审计：版本行已删，出处只存审计（所选版本翻译节点/译文摘要）
      try { insertAudit(storage.db, { id: randomUUID(), taskId: id, actor: 'user', action: 'ledger.select-version', target: `${id}#${v.idx}`, result: 'ok', ts: Date.now(), meta: JSON.stringify({ versionId: Number(versionId), nodeId: v.node_id ?? null, target: v.target != null ? String(v.target).slice(0, 120) : null, backup: backupSaved }) }); } catch (e) { logSwallowed('tasks-routes.ts', e); }
      return { ok: true, nodeId: selectedNodeId, backupSaved };
    });

    // 清除某 idx 的版本选择（导出时默认用最新）
    app.post('/tasks/:id/versions/:idx/clear-selection', { schema: { params: { type: 'object', required: ['id', 'idx'], properties: { id: { type: 'string' }, idx: { type: 'string' } } } } }, async (req: FastifyRequest<{ Params: { id: string; idx: string } }>) => {
      const { id, idx } = req.params;
      clearSelectedByIdx(storage.db, id, Number(idx));
      return { ok: true };
    });

    app.delete('/tasks/:id', { schema: { params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } } } }, async (req: FastifyRequest<{ Params: { id: string } }>) => {
      const id = sanitizeName(req.params?.id);
      const curStatus = getTaskStatus(storage.db, id);
      const cur = curStatus !== undefined ? { status: curStatus } : undefined;
      if (!cur) return { ok: false, error: 'not found', message: '任务不存在或已删除' };
      if (runningTasks.has(id) || cur.status === 'running') {
        return { ok: false, error: 'already running', message: '任务正在运行，请先暂停并等待当前批次停止后再删除' };
      }
      if (cur?.status === 'pending_delete') return { ok: false, error: 'already pending delete' };
      // 正在导入：先取消后台导入（批次间检查），再立即删除，避免导入继续写入孤儿 ledger/queue
      if (importingTasks.has(id)) {
        cancelledImports.add(id);
        deleteQueueByTask(storage.db, id);
        deleteLedgerByTask(storage.db, id);
        deleteCheckpointByTask(storage.db, id);
        deleteEntryVersionsByTask(storage.db, id);
        deleteEntryBackupsByTask(storage.db, id);
        deleteGlossaryByTask(storage.db, id);
        deleteTask(storage.db, id);
        try { const { cleanupAllTaskFiles } = await import('../../../application/task/cleanup.js'); await cleanupAllTaskFiles(id); } catch (e) { logSwallowed('tasks-routes.ts', e); }
        broadcast({ type: 'task-deleted', id });
        return { ok: true, deleted: true, immediate: true, cancelledImport: true };
      }
      // 未开始翻译（pending 且无已翻译词条）：直接删除，不导出、不延迟
      const translatedCount = countLedgerDoneByTask(storage.db, id);
      if (cur?.status === 'pending' && translatedCount === 0) {
        deleteQueueByTask(storage.db, id);
        deleteLedgerByTask(storage.db, id);
        deleteCheckpointByTask(storage.db, id);
        deleteEntryVersionsByTask(storage.db, id);
        deleteEntryBackupsByTask(storage.db, id);
        deleteGlossaryByTask(storage.db, id);
        deleteTask(storage.db, id);
        try { const { cleanupAllTaskFiles } = await import('../../../application/task/cleanup.js'); await cleanupAllTaskFiles(id); } catch (e) { logSwallowed('tasks-routes.ts', e); }
        broadcast({ type: 'task-deleted', id });
        return { ok: true, deleted: true, immediate: true };
      }
      // 从首个 await 前就原子标记待删除：阻止导出/清理期间被 /run 重新启动，也避免重复删除并发导出。
      const deleteAfter = Date.now() + 5 * 60 * 1000;
      const marked = markTaskPendingDelete(storage.db, id, deleteAfter, Date.now(), ['pending', 'paused', 'failed', 'done', 'cancelled']);
      if (!marked) return { ok: false, error: 'task-state-changed', message: '任务状态已变化，请刷新后重试' };
      const rows = listLedgerExportRowsForDelete(storage.db, id);
      const exportedRows = rows.filter((r) => r.target && r.state !== 'untranslated' && r.state !== 'failed');
      // 整批预载版本目标（选中优先、其次最新），替代逐行两次同步查询（大任务删除导出耗时主因之一）
      const delTargets = getVersionTargetsByIdxs(storage.db, id, exportedRows.map((r) => Number(r.idx ?? 0)));
      const resolveTargetDel = (idx: number, fallback: string): string => {
        const sel = delTargets.selected.get(idx);
        if (sel) return String(sel);
        const latest = delTargets.latest.get(idx);
        if (latest) return String(latest);
        return fallback;
      };
      const shapedDel = await readJsonSkeleton(id);
      let exportedText: string | null = null;
      let exportedCount: number;
      if (shapedDel) {
        const dt = new Map<number, string>();
        let delN = 0;
        for (const r of exportedRows) {
          dt.set(Number(r.idx ?? 0), resolveTargetDel(Number(r.idx ?? 0), String(r.target ?? '')));
          // 大任务导出分片让步，避免长同步循环占住事件循环
          if ((++delN % 5000) === 0) await new Promise<void>((res) => setImmediate(res));
        }
        exportedText = renderJsonSkeletonText(shapedDel.kind, shapedDel.text, dt);
        exportedCount = exportedRows.length;
      } else {
        // 流式写盘（source 字典序）；失败兜底回内存整串
        try {
          exportedCount = await writeSourceSortedExportJson(`data/output/${id}.json`, iterateLedgerExportRowsSorted(storage.db, id), (r) => {
            if (!r.target || r.state === 'untranslated' || r.state === 'failed') return null;
            const resolved = resolveTargetDel(Number(r.idx ?? 0), String(r.target ?? ''));
            return resolved ? String(resolved) : null;
          });
        } catch {
          const exported = buildExportMap(exportedRows.map((r) => ({ ...r, target: resolveTargetDel(Number(r.idx ?? 0), String(r.target ?? '')) })));
          exportedText = JSON.stringify(exported, null, 2);
          exportedCount = Object.keys(exported).length;
        }
      }
      try {
        const fsPromises = await import('node:fs/promises');
        await fsPromises.mkdir('data/output', { recursive: true });
        if (exportedText !== null) await fsPromises.writeFile(`data/output/${id}.json`, exportedText);
        // 登记产物记录，便于产物管理页下载/删除与保留期清理
        try {
          const stat = await fsPromises.stat(`data/output/${id}.json`);
          const retentionDays = getRetentionDays(storage, 'artifactRetentionDays', 7);
          const now = Date.now();
          const taskRow = getTaskNameRow(storage.db, id);
          upsertArtifact(storage.db, { id: `artifact-${id}`, taskId: id, taskName: String(taskRow?.name ?? taskRow?.display_name ?? id), fileName: `${id}.json`, filePath: `data/output/${id}.json`, kind: 'final', targetLang: normalizeTargetLang(getTaskTargetLang(storage.db, id)) ?? DEFAULT_TARGET_LANG, sizeBytes: stat.size, sourceFileName: `${id}.json`, createdAt: now, expiresAt: now + retentionDays * 86400000, deletedAt: null });
        } catch (e) { logSwallowed('tasks-routes.ts', e); }
      } catch (e) { logSwallowed('tasks-routes.ts', e); }
      // 延迟删除：先导出，到期后由后台清理任务实际删除
      broadcast({ type: 'task-pending-delete', id, deleteAfter });
      return { ok: true, pendingDelete: true, exported: exportedCount, deleteAfter, message: '任务已标记删除，最终产物可在产物管理页下载/删除' };
    });

    app.post('/tasks/pause-all', async () => {
      let affected = 0;
      try {
        for (const tid0 of Array.from(runningTasks)) {
          const tid = sanitizeName(tid0 ?? '');
          if (!tid) continue;
          // 只给真正有后台 worker 且 DB 仍为 running 的任务发停止请求；结果由 worker 在批次边界落库。
          if (getTaskStatus(storage.db, tid) !== 'running') continue;
          taskStopFlags.set(tid, 'paused');
          affected++;
        }
      } catch (e) { logSwallowed('tasks-routes.ts', e); }
      return { ok: true, affected };
    });

    for (const action of ['pause', 'cancel']) {
      app.post(`/tasks/:id/${action}`, { schema: { params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } } } }, async (req: FastifyRequest<{ Params: { id: string } }>) => {
        const id = sanitizeName(req.params?.id);
        const stopStatus = action === 'pause' ? 'paused' : 'cancelled';
        const status = getTaskStatus(storage.db, id);
        if (status === undefined) return { ok: false, error: 'not found', message: '任务不存在或已删除' };
        if (status !== 'running' || !runningTasks.has(id)) {
          return { ok: false, error: 'not running', message: action === 'pause' ? '只有正在翻译的任务可以暂停' : '只有正在翻译的任务可以取消' };
        }
        taskStopFlags.set(id, stopStatus);
        // 不提前写终态；worker 在当前批次边界停止后写 paused/cancelled 并广播。
        return { ok: true, stopping: true };
      });
    }

    // 旧版 /resume 只把状态改成 running 却不启动 worker，会让任务永久假运行。
    // 保留路径给出明确迁移提示，真正恢复统一走 POST /tasks/:id/run。
    app.post('/tasks/:id/resume', { schema: { params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } } } }, async (req: FastifyRequest<{ Params: { id: string } }>) => {
      const id = sanitizeName(req.params?.id);
      if (getTaskStatus(storage.db, id) === undefined) return { ok: false, error: 'not found', message: '任务不存在或已删除' };
      return { ok: false, error: 'use-run', message: '请使用「开始翻译」恢复任务' };
    });
  };
