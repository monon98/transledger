/**
 * 守护进程路由（运维域）：审计日志与导出、产物管理、保留期/并发设置、日志查看与刷新。
 * 由 routes.ts 的 registerRoutes 调用，行为与原内嵌实现保持一致。
 */

import type { FastifyInstance } from 'fastify';
import type { Storage } from '../../../infrastructure/storage/storage.js';
import { env } from '../../../config/env.js';
import { queryAudit, listAuditFiltered, type AuditFilter } from '../../../infrastructure/storage/repositories/audit.js';
import { auditRowsToCsv } from '../audit-csv.js';
import { listActiveArtifacts, getArtifactByIdOrFileName, upsertArtifact, markArtifactDeleted, deleteArtifactByIdOrFileName, countArtifactsByTask } from '../../../infrastructure/storage/repositories/artifacts.js';
import { setSetting as repoSetSetting, getSetting as repoGetSetting } from '../../../infrastructure/storage/repositories/settings.js';
import { logger, getLogLevel, setLogLevel, isLogLevel, LOG_LEVELS } from '../../../infrastructure/logging/logger.js';
import { logSwallowed } from '../../../infrastructure/logging/logger.js';
import { parseEntryConcurrencyInput } from '../../../domain/nodes/node-update.js';

type ArtifactRow = {
  id?: unknown; task_id?: unknown; task_name?: unknown; file_name?: unknown; file_path?: unknown;
  size_bytes?: unknown; target_lang?: unknown; created_at?: unknown; expires_at?: unknown; deleted_at?: unknown;
};

export interface OpsRouteDeps {
  app: FastifyInstance;
  storage: Storage;
  sanitizeName: (value: unknown) => string;
  safeOutputPath: (input: unknown) => string | null;
  setSetting: (key: string, value: string) => void;
  getRetentionDays: (storage: Storage, key: string, def: number) => number;
  getEntryConcurrency: () => number;
}

const AUDIT_DEFAULT_LIMIT = 50;
const AUDIT_MAX_LIMIT = 200;

function auditText(value: unknown, maxLength: number): string {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
}

function auditTimestamp(value: unknown): number | undefined {
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const n = Number(value.trim());
    return Number.isSafeInteger(n) ? n : undefined;
  }
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  return undefined;
}

function parseAuditQuery(raw: unknown): { filter: AuditFilter; limit: number; offset: number } {
  const query = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const actor = auditText(query.actor, 64);
  const action = auditText(query.action, 128);
  const result = auditText(query.result, 32);
  const taskId = auditText(query.taskId ?? query.task_id, 128);
  const from = auditTimestamp(query.from);
  const to = auditTimestamp(query.to);
  const q = auditText(query.q, 200);
  const filter: AuditFilter = {};
  if (actor) filter.actor = actor;
  if (action) filter.action = action;
  if (result) filter.result = result;
  if (taskId) filter.taskId = taskId;
  if (from !== undefined) filter.from = from;
  if (to !== undefined) filter.to = to;
  if (q) filter.q = q;

  const rawLimit = Number(query.limit);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0
    ? Math.min(AUDIT_MAX_LIMIT, Math.max(1, Math.floor(rawLimit)))
    : AUDIT_DEFAULT_LIMIT;
  const rawOffset = Number(query.offset);
  const offset = Number.isFinite(rawOffset) && rawOffset > 0
    ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(rawOffset))
    : 0;
  return { filter, limit, offset };
}

export function registerOpsRoutes({ app, storage, sanitizeName, safeOutputPath, setSetting, getRetentionDays, getEntryConcurrency }: OpsRouteDeps): void {
  app.get('/audit', async (req) => {
    const { filter, limit, offset } = parseAuditQuery(req.query);
    const { items, total } = queryAudit(storage.db, filter, limit, offset);
    return {
      items,
      total,
      limit,
      offset,
      hasMore: offset + items.length < total,
      retentionDays: getRetentionDays(storage, 'logRetentionDays', 30),
    };
  });
  app.get('/audit/export', async (req, reply) => {
    const { filter } = parseAuditQuery(req.query);
    const rows = listAuditFiltered(storage.db, filter);
    reply.header('Content-Type', 'text/csv; charset=utf-8');
    reply.header('Content-Disposition', 'attachment; filename="audit.csv"');
    reply.header('Cache-Control', 'no-store');
    return `\uFEFF${auditRowsToCsv(rows)}`;
  });

  // 产物管理路由
  app.get('/artifacts', { schema: { querystring: { type: 'object', properties: { taskId: { type: 'string' }, task_id: { type: 'string' }, page: { type: 'string' }, pageSize: { type: 'string' }, page_size: { type: 'string' }, limit: { type: 'string' }, offset: { type: 'string' } } } } }, async (req: import('fastify').FastifyRequest<{ Querystring: { taskId?: string; task_id?: string; page?: string; pageSize?: string; page_size?: string; limit?: string; offset?: string } }>) => {
    const taskId = sanitizeName(req.query?.taskId ?? req.query?.task_id);
    const page = Number(req.query?.page ?? 1) || 1;
    const pageSize = Number(req.query?.pageSize ?? req.query?.page_size ?? req.query?.limit ?? 50) || 50;
    const limit = Number(req.query?.limit ?? pageSize) || pageSize;
    const offset = Number(req.query?.offset ?? ((page - 1) * pageSize)) || 0;
    const now = Date.now();
    // 仅展示 DB 已登记且未删除、未过期的产物
    const rows = listActiveArtifacts(storage.db, now, getRetentionDays(storage, 'artifactRetentionDays', 7));
    type ArtifactListItem = {
      id: string; taskId: unknown; taskName: unknown; fileName: string; sizeBytes: unknown;
      targetLang: unknown; createdAt: unknown; expiresAt: unknown; downloadUrl: string; deletedAt: unknown; _path: string | null;
    };
    let files: ArtifactListItem[] = rows.map((rec): ArtifactListItem | null => {
      if (taskId && rec.task_id && sanitizeName(rec.task_id) !== taskId) return null;
      const fp = safeOutputPath(rec.file_path ?? rec.file_name);
      return {
        id: sanitizeName(rec.id),
        taskId: rec.task_id ?? null,
        taskName: rec.task_name ?? null,
        fileName: sanitizeName(rec.file_name),
        sizeBytes: rec.size_bytes ?? 0,
        targetLang: rec.target_lang ?? null,
        createdAt: rec.created_at,
        expiresAt: rec.expires_at,
        downloadUrl: `/artifacts/${encodeURIComponent(sanitizeName(rec.id))}/download`,
        deletedAt: rec.deleted_at ?? null,
        _path: fp,
      };
    }).filter((x): x is ArtifactListItem => x !== null);
    if (taskId) {
      files = files.filter(f => f.taskId === taskId || String(f.fileName).startsWith(taskId));
    }
    const total = files.length;
    const paged = files.slice(offset, offset + limit).map(({ _path, ...rest }) => rest);
    return { items: paged, total, page, pageSize };
  });

  app.get('/artifacts/:id', { schema: { params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } } } }, async (req, reply) => {
    const dec = sanitizeName(decodeURIComponent((req.params as { id: string }).id));
    let rec: ArtifactRow | undefined = undefined;
    try { rec = getArtifactByIdOrFileName(storage.db, dec); } catch (e) { logSwallowed('ops-routes.ts', e); }
    if (!rec || rec.deleted_at) { reply.code(404); return { error: 'not found' }; }
    const fileName = sanitizeName(rec.file_name ?? dec);
    const fp = safeOutputPath(rec.file_path ?? fileName);
    if (!fp) { reply.code(400); return { error: 'invalid path' }; }
    const fsPromises = await import('node:fs/promises');
    try { await fsPromises.access(fp); } catch { reply.code(404); return { error: 'not found' }; }
    const stat = await fsPromises.stat(fp);
    const retentionDays = getRetentionDays(storage, 'artifactRetentionDays', 7);
    const createdAt = typeof rec.created_at === 'number' ? rec.created_at : stat.mtimeMs;
    if (typeof rec.expires_at === 'number' && rec.expires_at <= Date.now()) { reply.code(410); return { error: 'expired' }; }
    return {
      id: sanitizeName(rec.id ?? fileName),
      taskId: rec.task_id ?? null,
      taskName: rec.task_name ?? null,
      fileName,
      sizeBytes: rec.size_bytes ?? stat.size,
      targetLang: rec.target_lang ?? null,
      createdAt,
      expiresAt: rec.expires_at ?? (createdAt + retentionDays * 86400000),
      downloadUrl: `/artifacts/${encodeURIComponent(sanitizeName(rec.id ?? fileName))}/download`,
      deletedAt: rec.deleted_at ?? null,
    };
  });

  app.get('/artifacts/:id/download', { schema: { params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } } } }, async (req, reply) => {
    const dec = sanitizeName(decodeURIComponent((req.params as { id: string }).id));
    let rec: ArtifactRow | undefined = undefined;
    try { rec = getArtifactByIdOrFileName(storage.db, dec); } catch (e) { logSwallowed('ops-routes.ts', e); }
    if (!rec || rec.deleted_at || (typeof rec.expires_at === 'number' && rec.expires_at <= Date.now())) { reply.code(404); return { error: 'not found' }; }
    const fileName = sanitizeName(rec.file_name ?? dec);
    const fp = safeOutputPath(rec.file_path ?? fileName);
    if (!fp) { reply.code(400); return { error: 'invalid path' }; }
    const { readFile, access } = await import('node:fs/promises');
    try { await access(fp); } catch { reply.code(404); return { error: 'not found' }; }
    const buf = await readFile(fp);
     const ext = String(fileName).toLowerCase().split('.').pop() || '';
     const contentType = ext === 'json' ? 'application/json; charset=utf-8' : ext === 'txt' ? 'text/plain; charset=utf-8' : 'application/octet-stream';
     reply.header('Content-Type', contentType);
    reply.header('Content-Disposition', `attachment; filename="${fileName}"`);
    return buf;
  });

  app.post('/artifacts', { schema: { body: { type: 'object', properties: { sourceFileName: { type: 'string' }, source_file_name: { type: 'string' }, fileName: { type: 'string' }, filename: { type: 'string' }, file_name: { type: 'string' }, lang: { type: 'string' }, suffix: { type: 'string' }, filePath: { type: 'string' }, file_path: { type: 'string' }, taskId: { type: 'string' }, task_id: { type: 'string' }, taskName: { type: 'string' }, task_name: { type: 'string' }, targetLang: { type: 'string' }, target_lang: { type: 'string' }, id: { type: 'string' }, kind: { type: 'string' }, sizeBytes: { type: 'number' }, size_bytes: { type: 'number' } } } } }, async (req, reply) => {
    const body = (req.body ?? null) as {
      sourceFileName?: unknown; source_file_name?: unknown; fileName?: unknown; filename?: unknown; file_name?: unknown;
      lang?: unknown; suffix?: unknown; filePath?: unknown; file_path?: unknown;
      taskId?: unknown; task_id?: unknown; taskName?: unknown; task_name?: unknown;
      targetLang?: unknown; target_lang?: unknown; sizeBytes?: unknown; size_bytes?: unknown;
      id?: unknown; kind?: unknown;
    } | null;
    const sourceFileName = sanitizeName(body?.sourceFileName ?? body?.source_file_name ?? body?.fileName ?? body?.filename ?? 'artifact');
    const lang = sanitizeName(body?.lang ?? body?.suffix ?? 'zh') || 'zh';
    const fileName = sanitizeName(body?.fileName ?? body?.file_name ?? `${sourceFileName}.${lang}`);
    const requestedPath = body?.filePath ?? body?.file_path ?? `data/output/${fileName}`;
    const filePath = safeOutputPath(requestedPath) ?? `data/output/${fileName}`;
    if (!safeOutputPath(filePath)) { reply.code(400); return { error: 'invalid path' }; }
    const taskId: unknown = body?.taskId ?? body?.task_id ?? null;
    const taskName: unknown = body?.taskName ?? body?.task_name ?? null;
    const targetLang: unknown = body?.targetLang ?? body?.target_lang ?? null;
    const now = Date.now();
    const retentionDays = getRetentionDays(storage, 'artifactRetentionDays', 7);
    let sizeBytes: unknown = body?.sizeBytes ?? body?.size_bytes;
    if (sizeBytes == null) {
      try { const { stat } = await import('node:fs/promises'); sizeBytes = (await stat(filePath)).size; } catch { sizeBytes = 0; }
    }
    const id = sanitizeName(body?.id ?? `artifact-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    upsertArtifact(storage.db, { id, taskId: taskId as string, taskName: taskName as string, fileName, filePath, kind: String(body?.kind ?? 'final'), targetLang: targetLang as string, sizeBytes: Number(sizeBytes ?? 0) || 0, sourceFileName, createdAt: now, expiresAt: now + retentionDays * 86400000, deletedAt: null });
    return { ok: true, id, fileName, expiresAt: now + retentionDays * 86400000 };
  });

  app.delete('/artifacts/:id', { schema: { params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } } } }, async (req) => {
    const dec = sanitizeName(decodeURIComponent((req.params as { id: string }).id));
    let rec: ArtifactRow | undefined = undefined;
    try { rec = getArtifactByIdOrFileName(storage.db, dec); } catch (e) { logSwallowed('ops-routes.ts', e); }
    const fileName = rec ? sanitizeName(rec.file_name ?? dec) : dec;
    const fp = rec ? safeOutputPath(rec.file_path ?? fileName) : safeOutputPath(fileName);
    if (fp) {
      try { const { unlink } = await import('node:fs/promises'); await unlink(fp); } catch (e) { logSwallowed('ops-routes.ts', e); }
    }
    try { markArtifactDeleted(storage.db, dec, Date.now()); } catch (e) { logSwallowed('ops-routes.ts', e); }
    try { deleteArtifactByIdOrFileName(storage.db, dec); } catch (e) { logSwallowed('ops-routes.ts', e); }
    // 原始产物（导入模板）保留至最终产物一并删除：该任务无剩余产物记录时删除原始模板文件
    try {
      const tid = rec?.task_id ? sanitizeName(rec.task_id) : '';
      if (tid && countArtifactsByTask(storage.db, tid) === 0) {
        const { unlink } = await import('node:fs/promises');
        try { await unlink(`data/tasks/${tid}.rvpacker.json`); } catch (e) { logSwallowed('ops-routes.ts', e); }
        try { await unlink(`data/tasks/${tid}.json`); } catch (e) { logSwallowed('ops-routes.ts', e); }
      }
    } catch (e) { logSwallowed('ops-routes.ts', e); }
    return { ok: true };
  });

  // 保留期设置
  app.get('/settings/artifacts', async () => ({ retentionDays: getRetentionDays(storage, 'artifactRetentionDays', 7) }));
  app.post('/settings/artifacts', { schema: { body: { type: 'object', properties: { retentionDays: { type: 'number' } }, additionalProperties: false } } }, async (req) => {
    const body = (req.body ?? null) as { retentionDays?: unknown; retention_days?: unknown } | null;
    const n = Number(body?.retentionDays ?? body?.retention_days);
    if (Number.isFinite(n) && n > 0) setSetting('artifactRetentionDays', String(Math.floor(n)));
    return { retentionDays: getRetentionDays(storage, 'artifactRetentionDays', 7) };
  });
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
      logSwallowed('ops-routes.ts', e);
      reply.code(500);
      return { error: 'failed to save entry concurrency' };
    }
    try { logger.info({ scope: 'settings', entryConcurrency: v }, 'entry-concurrency updated'); } catch (e) { logSwallowed('ops-routes.ts', e); }
    return { ok: true, value: v };
  });
  app.get('/settings/logs', async () => ({ retentionDays: getRetentionDays(storage, 'logRetentionDays', 30) }));
  app.post('/settings/logs', { schema: { body: { type: 'object', required: ['retentionDays'], properties: { retentionDays: { type: 'number' } }, additionalProperties: false } } }, async (req, reply) => {
    const body = (req.body ?? null) as { retentionDays?: unknown } | null;
    const n = body?.retentionDays;
    if (typeof n !== 'number' || !Number.isFinite(n) || !Number.isInteger(n) || n < 1) {
      reply.code(400);
      return { error: 'retentionDays must be a positive integer' };
    }
    try { setSetting('logRetentionDays', String(n)); } catch (e) {
      logSwallowed('ops-routes.ts', e);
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
    try { repoSetSetting(storage.db, 'logLevel', raw); } catch (e) { logSwallowed('ops-routes.ts', e); }
    setLogLevel(raw);
    try { logger.warn({ scope: 'settings', logLevel: raw }, 'log level updated'); } catch (e) { logSwallowed('ops-routes.ts', e); }
    return { ok: true, level: raw };
  });

  // 日志：刷新确认接口保留兼容，不再为了“刷新”整文件数行；日志页直接 GET /logs 取最新数据。
  app.post('/logs/refresh', async () => {
    return { ok: true, refreshedAt: Date.now() };
  });

  // /logs 查询结果缓存：键含全部参数，指纹为各文件 mtime+size，文件变化即失效；上限 32 条防内存膨胀
  const logsCache = new Map<string, { fp: string; result: unknown }>();

  app.get('/logs', { schema: { querystring: { type: 'object', properties: { date: { type: 'string' }, limit: { type: 'string' }, offset: { type: 'string' }, q: { type: 'string' }, level: { type: 'string' }, tail: { type: 'string' } } } } }, async (req: import('fastify').FastifyRequest<{ Querystring: { date?: string; limit?: string; offset?: string; q?: string; level?: string; tail?: string } }>) => {
    const date = req.query?.date;
    const hasPaging = req.query?.limit !== undefined || req.query?.offset !== undefined || date !== undefined || req.query?.q !== undefined || req.query?.level !== undefined || req.query?.tail !== undefined;
    const tail = req.query?.tail === '1' || req.query?.tail === 'true';
    const limit = Math.min(1000, Math.max(1, Number(req.query?.limit ?? 100) || 100));
    const offset = Number(req.query?.offset ?? 0) || 0;
    try {
      const fsMod = await import('node:fs');
      const zlibMod = await import('node:zlib');
      const readline = await import('node:readline');
      const pathMod = await import('node:path');
      // 跨文件读取：按 date 查询（或带 q 搜索且非 tail）时额外纳入轮转文件（.gz 解压读取），时间序在当前文件之前
      const rotatedFiles: string[] = [];
      if (!tail && (date || req.query?.q)) {
        try {
          const dir = pathMod.dirname(env.LOG_PATH); const base = pathMod.basename(env.LOG_PATH);
          const ymd = date ? date.replace(/-/g, '') : '';
          for (const name of fsMod.readdirSync(dir).sort()) {
            if (!name.startsWith(`${base}.`)) continue;
            if (ymd && !name.includes(ymd)) continue;
            rotatedFiles.push(pathMod.join(dir, name));
          }
        } catch (e) { logSwallowed('ops-routes.ts', e); }
      }
      const logFiles = [...rotatedFiles, env.LOG_PATH];
      // 有界保留（M2）：仅保留当页窗口，或 tail/无参数模式下末尾 N 行；total 用计数器精确统计，不再全量驻留
      const keepLast = tail ? limit : 100;
      const ring: string[] = [];
      const page: string[] = [];
      let total = 0;
      const dayStart = date ? new Date(`${date}T00:00:00`).getTime() : 0;
      const dayEnd = date ? dayStart + 86400000 : 0;
      const q = req.query?.q ? String(req.query.q).toLowerCase() : '';
      const levelRaw = req.query?.level ? String(req.query.level).toLowerCase() : '';
      const levelMap: Record<string, number> = { trace: 10, debug: 20, info: 30, warn: 40, error: 50, fatal: 60 };
      const minLevel = levelRaw && levelRaw !== 'all' ? (levelMap[levelRaw] ?? (Number.isFinite(Number(levelRaw)) ? Number(levelRaw) : NaN)) : NaN;
      const cacheKey = JSON.stringify({ date: date ?? null, q, level: levelRaw, tail, limit, offset });
      const fp = logFiles.map((f) => { try { const s = fsMod.statSync(f); return `${f}:${s.mtimeMs}:${s.size}`; } catch { return `${f}:missing`; } }).join('|');
      const cacheHit = logsCache.get(cacheKey);
      if (cacheHit && cacheHit.fp === fp) return cacheHit.result;
      const storeAndReturn = (result: unknown) => {
        logsCache.set(cacheKey, { fp, result });
        if (logsCache.size > 32) { const first = logsCache.keys().next().value; if (first !== undefined) logsCache.delete(first); }
        return result;
      };
      const qRe = q ? new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') : null;
      const jsonNum = (line: string, key: string, minDigits: number): number => { const i = line.indexOf(key); if (i < 0) return NaN; let j = i + key.length; let v = 0; let n = 0; while (j < line.length) { const c = line.charCodeAt(j); if (c < 48 || c > 57) break; v = v * 10 + (c - 48); j++; n++; } return n >= minDigits ? v : NaN; };
      const matchLine = (line: string): boolean => {
        if (date) {
          if (!line.includes(String(date))) {
            const t = jsonNum(line, '"time":', 10);
            if (!Number.isFinite(t) || t < dayStart || t >= dayEnd) return false;
          }
        }
        if (qRe && !qRe.test(line)) return false;
        if (Number.isFinite(minLevel)) {
          const lv = jsonNum(line, '"level":', 1);
          if (!Number.isFinite(lv) || lv > 999 || lv < minLevel) return false;
        }
        return true;
      };
      // tail 尾窗读取：仅主文件（tail 时不含轮转文件），从尾按 4MB 起步展开，只读到凑齐 offset+limit 条匹配为止
      if (tail && logFiles.length === 1) {
        const fp1 = logFiles[0]!;
        const stat = fsMod.statSync(fp1);
        let windowBytes = 4 * 1024 * 1024;
        let matched: string[] = [];
        for (;;) {
          const start = Math.max(0, stat.size - windowBytes);
          const h = await fsMod.promises.open(fp1, 'r');
          try {
            const len = stat.size - start;
            const buf = Buffer.alloc(len);
            await h.read(buf, 0, len, start);
            const lines = buf.toString('utf8').split('\n');
            if (start > 0) lines.shift();
            matched = lines.filter(matchLine);
          } finally { await h.close(); }
          // 与原 ring 语义一致：tail 返回最后 limit 条匹配（忽略 offset）；窗口展开到文件头时 total 精确，
          // 超大文件（窗口达 64MB 且已凑齐 limit 条）时 total 为窗口内计数下界，避免为计数全量扫描。
          if (start === 0 || (matched.length >= limit && windowBytes >= 64 * 1024 * 1024)) break;
          windowBytes *= 2;
        }
        return storeAndReturn({ date: date ?? null, lines: matched.slice(-limit), total: matched.length, offset, limit });
      }
      for (const fp of logFiles) {
        let rl: ReturnType<typeof readline.createInterface>;
        try {
          const input = fp.endsWith('.gz') ? fsMod.createReadStream(fp).pipe(zlibMod.createGunzip()) : fsMod.createReadStream(fp, { encoding: 'utf8' });
          rl = readline.createInterface({ input, crlfDelay: Infinity });
        } catch { continue; }
        try {
        for await (const line of rl) {
        if (!matchLine(line)) continue;
        const idx = total++;
        if (!hasPaging || tail) {
          ring.push(line);
          if (ring.length > keepLast) ring.shift();
        } else if (idx >= offset && idx < offset + limit) {
          page.push(line);
        }
        }
        } catch { /* 单个轮转文件损坏/读取失败时跳过，不影响其余文件 */ }
      }
      if (!hasPaging) {
        return storeAndReturn(ring);
      }
      return storeAndReturn({ date: date ?? null, lines: tail ? ring : page, total, offset, limit });
    } catch {
      if (!hasPaging) return [];
      return { date: date ?? null, lines: [], total: 0, offset, limit };
    }
  });
}
