import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import type { Storage } from '../../../../infrastructure/storage/storage.js';
import { getTaskNameRow, getTaskTargetLang } from '../../../../infrastructure/storage/repositories/tasks.js';
import { DEFAULT_TARGET_LANG, normalizeTargetLang } from '../../../../domain/translation/languages.js';
import { listLedgerExportRows, getLedgerExportFingerprint, iterateLedgerExportRowsSorted } from '../../../../infrastructure/storage/repositories/ledger.js';
import { getVersionTargetsByIdxs } from '../../../../infrastructure/storage/repositories/versions.js';
import { upsertArtifact, getArtifactByTaskAndFileName } from '../../../../infrastructure/storage/repositories/artifacts.js';
import { isTxtTemplate, renderTxt, renderTxtFromEntries } from '../../../../application/format/txt.js';
import { isZipManifest, renderZipFiles, buildZipBuffer, renderJsonSkeletonText, type ZipManifest, type ZipFileRecord } from '../../../../application/format/zip.js';
import { writeSourceSortedExportJson } from '../../../../application/format/export-json.js';
import { readFileSync, createReadStream, existsSync, statSync } from 'node:fs';
import { join as pathJoin, basename as pathBasename } from 'node:path';
import { logSwallowed } from '../../../../infrastructure/logging/logger.js';
import { buildExportMap, readJsonSkeleton, type ExportRow } from './task-export-helpers.js';
import { pathParamsSchema } from '../../schemas/common.js';

export interface TaskExportRouteDeps {
  app: FastifyInstance;
  storage: Storage;
  sanitizeName: (value: unknown) => string;
  getRetentionDays: (storage: Storage, key: string, def: number) => number;
}

export const registerTaskExportRoutes = (ctx: TaskExportRouteDeps): void => {
  const { app, storage, sanitizeName, getRetentionDays } = ctx;

    app.get('/tasks/:id/export', { schema: { tags: ['任务'], summary: '导出任务译文', params: pathParamsSchema('id'), querystring: { type: 'object', properties: { format: { type: 'string', description: '导出格式：json/txt/zip（txt 兼容旧值 rvpacker-txt）；缺省按任务导入格式与模板自动选择' } } } } }, async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {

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
        try { const fsPromises0 = await import('node:fs/promises'); await fsPromises0.access(`data/tasks/${id}.rvpacker.json`); effectiveFormat = 'txt'; } catch (e) { logSwallowed('tasks-export-routes.ts', e); }
      }
      // zip 导出：清单存在（或显式 ?format=zip）时按清单逐文件渲染重打包
      let zipManifest: ZipManifest | null = null;
      try {
        const fsM = await import('node:fs/promises');
        const rawM = await fsM.readFile(`data/tasks/${id}/manifest.json`, 'utf-8');
        const parsedM: unknown = JSON.parse(rawM);
        if (isZipManifest(parsedM)) zipManifest = parsedM;
      } catch (e) { logSwallowed('tasks-export-routes.ts', e); }
      if (effectiveFormat === 'zip' || (!effectiveFormat && zipManifest)) {
        if (!zipManifest) return reply.code(404).send({ error: 'zip manifest not found' });
        const zipFileName = `${id}.zip`;
        const zipPath = `data/output/${id}.zip`;
        if (serveCachedArtifact(zipFileName, zipPath)) {
          reply.header('Content-Disposition', `attachment; filename="${id}.zip"`);
          try { reply.header('Content-Length', String(statSync(zipPath).size)); } catch (e) { logSwallowed('tasks-export-routes.ts', e); }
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
          } catch (e) { logSwallowed('tasks-export-routes.ts', e); }
        } catch (e) { logSwallowed('tasks-export-routes.ts', e); }
        reply.header('Content-Disposition', `attachment; filename="${id}.zip"`);
        return reply.type('application/zip').send(buf);
      }
      if (effectiveFormat === 'txt' || effectiveFormat === 'rvpacker-txt') {
        const txtFileName = `${id}.txt`;
        const txtPath = `data/output/${id}.txt`;
        if (serveCachedArtifact(txtFileName, txtPath)) {
          reply.header('Content-Disposition', `attachment; filename="${id}.txt"`);
          try { reply.header('Content-Length', String(statSync(txtPath).size)); } catch (e) { logSwallowed('tasks-export-routes.ts', e); }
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
        } catch (e) { logSwallowed('tasks-export-routes.ts', e); }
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
          } catch (e) { logSwallowed('tasks-export-routes.ts', e); }
        } catch (e) { logSwallowed('tasks-export-routes.ts', e); }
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
          try { reply.header('Content-Length', String(statSync(shapedPath).size)); } catch (e) { logSwallowed('tasks-export-routes.ts', e); }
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
          } catch (e) { logSwallowed('tasks-export-routes.ts', e); }
        } catch (e) { logSwallowed('tasks-export-routes.ts', e); }
        reply.header('Content-Type', 'application/json');
        reply.header('Content-Disposition', `attachment; filename="${shaped.name.replace(/["\r\n]/g, '')}"`);
        return reply.send(stext);
      }
      const plainFileName = `${id}.json`;
      const plainPath = `data/output/${id}.json`;
      if (serveCachedArtifact(plainFileName, plainPath)) {
        reply.header('Content-Type', 'application/json');
        reply.header('Content-Disposition', `attachment; filename="${id}.json"`);
        try { reply.header('Content-Length', String(statSync(plainPath).size)); } catch (e) { logSwallowed('tasks-export-routes.ts', e); }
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
        } catch (e) { logSwallowed('tasks-export-routes.ts', e); }
      } catch (e) { logSwallowed('tasks-export-routes.ts', e); }
      try {
        reply.header('Content-Type', 'application/json');
        reply.header('Content-Disposition', `attachment; filename="${id}.json"`);
        if (streamOk) { try { reply.header('Content-Length', String(statSync(plainPath).size)); } catch (e) { logSwallowed('tasks-export-routes.ts', e); } }
      } catch (e) { logSwallowed('tasks-export-routes.ts', e); }
      // 流式写盘失败兜底：返回内存映射（与旧行为一致）
      if (!streamOk) {
        return buildExportMap(rows.filter((r) => r.target && r.state !== 'untranslated' && r.state !== 'failed').map((r) => ({ ...r, target: resolveTarget(Number(r.idx ?? 0), String(r.target ?? ''), String(r.state ?? ''), String(r.source ?? r.target ?? '')) })));
      }
      return reply.send(createReadStream(plainPath));
    });
};
