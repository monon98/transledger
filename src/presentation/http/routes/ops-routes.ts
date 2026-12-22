/**
 * 守护进程路由（运维域）：审计日志与导出、产物管理、保留期/并发设置、日志查看与刷新。
 * 由 routes.ts 的 registerRoutes 调用，行为与原内嵌实现保持一致。
 */

import type { FastifyInstance } from 'fastify';
import { createReadStream, existsSync } from 'node:fs';
import { stat, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import type { Storage } from '../../../infrastructure/storage/storage.js';
import { env } from '../../../config/env.js';
import { queryAudit, listAuditFiltered, type AuditFilter } from '../../../infrastructure/storage/repositories/audit.js';
import { auditRowsToCsv } from '../audit-csv.js';
import { listActiveArtifacts, getArtifactById, getArtifactByIdOrFileName, upsertArtifact, deleteArtifactById, listArtifactFileRefs, effectiveArtifactExpiresAt, isArtifactExpired, normalizeArtifactRetentionDays, ARTIFACT_RETENTION_DEFAULT, ARTIFACT_RETENTION_MAX } from '../../../infrastructure/storage/repositories/artifacts.js';
import { setSetting as repoSetSetting, getSetting as repoGetSetting, isCodeSnippetFilterEnabled, setCodeSnippetFilterEnabled, getDefaultTargetLang, setDefaultTargetLang } from '../../../infrastructure/storage/repositories/settings.js';
import { logger, getLogLevel, setLogLevel, isLogLevel, LOG_LEVELS } from '../../../infrastructure/logging/logger.js';
import { logSwallowed } from '../../../infrastructure/logging/logger.js';
import { parseEntryConcurrencyInput } from '../../../domain/nodes/node-update.js';
import { normalizeTargetLang, unsupportedTargetLangMessage } from '../../../domain/translation/languages.js';

type ArtifactRow = {
  id?: unknown; task_id?: unknown; task_name?: unknown; file_name?: unknown; file_path?: unknown;
  kind?: unknown; size_bytes?: unknown; source_file_name?: unknown; target_lang?: unknown; created_at?: unknown; expires_at?: unknown; deleted_at?: unknown;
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
const ARTIFACT_DEFAULT_LIMIT = 20;
const ARTIFACT_MAX_LIMIT = 100;
const ARTIFACT_MAX_PAGE = 100000000;

type ArtifactListQuery = {
  ok: true; taskId: string; q: string; lang: string; format: string;
  limit: number; offset: number; page: number;
} | { ok: false; error: string };

function parseArtifactListQuery(raw: unknown, sanitize: (value: unknown) => string): ArtifactListQuery {
  const q = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const scalar = (value: unknown): string | null | undefined => {
    if (value === undefined || value === '') return undefined;
    return typeof value === 'string' ? value : null;
  };
  const taskIdRaw = scalar(q.taskId ?? q.task_id);
  const qRaw = scalar(q.q);
  const langRaw = scalar(q.lang);
  const formatRaw = scalar(q.format ?? q.ext);
  const pageRaw = scalar(q.page);
  const limitRaw = scalar(q.limit ?? q.pageSize ?? q.page_size);
  const offsetRaw = scalar(q.offset);
  if (taskIdRaw === null || qRaw === null || langRaw === null || formatRaw === null || pageRaw === null || limitRaw === null || offsetRaw === null) {
    return { ok: false, error: 'query parameters must be single strings' };
  }
  const parsePositive = (value: string | undefined, fallback: number, max: number, name: string): number | string => {
    if (value === undefined) return fallback;
    if (!/^\d+$/.test(value.trim())) return `${name} must be a positive integer`;
    const n = Number(value.trim());
    if (!Number.isSafeInteger(n) || n < 1 || n > max) return `${name} must be an integer between 1 and ${max}`;
    return n;
  };
  const limit = parsePositive(limitRaw, ARTIFACT_DEFAULT_LIMIT, ARTIFACT_MAX_LIMIT, 'limit');
  if (typeof limit === 'string') return { ok: false, error: limit };
  const page = parsePositive(pageRaw, 1, ARTIFACT_MAX_PAGE, 'page');
  if (typeof page === 'string') return { ok: false, error: page };
  let offset: number;
  if (offsetRaw !== undefined) {
    if (!/^\d+$/.test(offsetRaw.trim()) || !Number.isSafeInteger(Number(offsetRaw))) {
      return { ok: false, error: 'offset must be a non-negative integer' };
    }
    offset = Number(offsetRaw.trim());
  } else {
    offset = (page - 1) * limit;
    if (!Number.isSafeInteger(offset)) return { ok: false, error: 'page is too large' };
  }
  const format = String(formatRaw ?? '').trim().toLowerCase();
  if (format && !['all', 'json', 'txt', 'zip', 'other'].includes(format)) {
    return { ok: false, error: 'format must be one of all, json, txt, zip, other' };
  }
  const keyword = String(qRaw ?? '').trim().slice(0, 200);
  return {
    ok: true,
    taskId: sanitize(taskIdRaw),
    q: keyword,
    lang: String(langRaw ?? '').trim(),
    format: format === 'all' ? '' : format,
    limit,
    offset,
    page: Math.floor(offset / limit) + 1,
  };
}

function decodeArtifactKey(raw: unknown, sanitize: (value: unknown) => string): string {
  const value = String(raw ?? '');
  try { return sanitize(decodeURIComponent(value)); } catch { return sanitize(value); }
}

function artifactExtension(fileName: string): string {
  const s = fileName;
  const i = s.lastIndexOf('.');
  return i >= 0 ? s.slice(i + 1).toLowerCase() : '';
}

function artifactContentDisposition(fileName: string): string {
  const ext = artifactExtension(fileName);
  let fallback = fileName.replace(/[^\x20-\x7e]|["\\]/g, '_').trim() || 'artifact';
  if (!/[A-Za-z0-9]/.test(fallback)) fallback = ext ? `artifact.${ext}` : 'artifact';
  const encoded = encodeURIComponent(fileName).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}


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

  // 产物管理路由：列表/到期判定统一按“创建时间 + 当前保留期”，外部接口不再维护第二套 stored 到期语义。
  app.get('/artifacts', async (req, reply) => {
    const parsed = parseArtifactListQuery(req.query, sanitizeName);
    if (!parsed.ok) {
      reply.code(400);
      return { error: parsed.error };
    }
    const now = Date.now();
    const retentionDays = normalizeArtifactRetentionDays(getRetentionDays(storage, 'artifactRetentionDays', ARTIFACT_RETENTION_DEFAULT));
    const rows = listActiveArtifacts(storage.db, now, retentionDays);
    const keyword = parsed.q.toLowerCase();
    const lang = parsed.lang.toLowerCase();
    type ArtifactListItem = {
      id: string; taskId: string | null; taskName: string | null; fileName: string; sourceFileName: string;
      kind: string; sizeBytes: number; targetLang: string | null; createdAt: number | null; expiresAt: number | null;
      downloadUrl: string; available: boolean; deletedAt?: unknown;
    };
    const files: ArtifactListItem[] = [];
    for (const rec of rows) {
      const taskId = rec.task_id == null ? null : sanitizeName(rec.task_id);
      if (parsed.taskId && taskId !== parsed.taskId) continue;
      const fileName = sanitizeName(rec.file_name);
      const sourceFileName = sanitizeName(rec.source_file_name ?? rec.file_name) || fileName;
      const targetLang = rec.target_lang == null ? null : String(rec.target_lang);
      if (lang && String(targetLang ?? '').toLowerCase() !== lang) continue;
      const ext = artifactExtension(fileName);
      if (parsed.format) {
        if (parsed.format === 'other') {
          if (['json', 'txt', 'zip'].includes(ext)) continue;
        } else if (ext !== parsed.format) continue;
      }
      if (keyword) {
        const haystack = [rec.id, rec.task_id, rec.task_name, rec.file_name, rec.source_file_name]
          .map((value) => String(value ?? '')).join('\n').toLowerCase();
        if (!haystack.includes(keyword)) continue;
      }
      const fp = safeOutputPath(rec.file_path ?? rec.file_name);
      const id = sanitizeName(rec.id);
      const expiresAt = effectiveArtifactExpiresAt(rec.created_at, retentionDays) ?? (typeof rec.expires_at === 'number' ? rec.expires_at : null);
      files.push({
        id,
        taskId: taskId || null,
        taskName: rec.task_name == null ? null : String(rec.task_name),
        fileName,
        sourceFileName,
        kind: String(rec.kind ?? 'final'),
        sizeBytes: Number(rec.size_bytes ?? 0) || 0,
        targetLang,
        createdAt: typeof rec.created_at === 'number' ? rec.created_at : null,
        expiresAt,
        downloadUrl: `/artifacts/${encodeURIComponent(id)}/download`,
        available: fp ? existsSync(fp) : false,
      });
    }
    const total = files.length;
    const items = files.slice(parsed.offset, parsed.offset + parsed.limit);
    return {
      items,
      total,
      limit: parsed.limit,
      offset: parsed.offset,
      page: parsed.page,
      pageSize: parsed.limit,
      hasMore: parsed.offset + items.length < total,
      retentionDays,
    };
  });

  app.get('/artifacts/:id', { schema: { params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } } } }, async (req, reply) => {
    const dec = decodeArtifactKey((req.params as { id: string }).id, sanitizeName);
    if (!dec) { reply.code(400); return { error: 'invalid artifact id' }; }
    let rec: ArtifactRow | undefined;
    try { rec = getArtifactByIdOrFileName(storage.db, dec); } catch (e) { logSwallowed('ops-routes.ts', e); }
    if (!rec || rec.deleted_at) { reply.code(404); return { error: 'not found' }; }
    const now = Date.now();
    const retentionDays = normalizeArtifactRetentionDays(getRetentionDays(storage, 'artifactRetentionDays', ARTIFACT_RETENTION_DEFAULT));
    if (isArtifactExpired(rec, now, retentionDays)) { reply.code(410); return { error: 'expired' }; }
    const fileName = sanitizeName(rec.file_name ?? dec);
    const fp = safeOutputPath(rec.file_path ?? fileName);
    if (!fp) { reply.code(400); return { error: 'invalid path' }; }
    let st: Awaited<ReturnType<typeof stat>>;
    try {
      st = await stat(fp);
      if (!st.isFile()) { reply.code(404); return { error: 'not found' }; }
    } catch (e) {
      const code = (e as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') { reply.code(404); return { error: 'not found' }; }
      logSwallowed('ops-routes.ts', e);
      reply.code(500);
      return { error: 'failed to read artifact' };
    }
    const id = sanitizeName(rec.id ?? fileName);
    return {
      id,
      taskId: rec.task_id ?? null,
      taskName: rec.task_name ?? null,
      fileName,
      sourceFileName: sanitizeName(rec.source_file_name ?? rec.file_name) || fileName,
      kind: rec.kind ?? 'final',
      sizeBytes: st.size,
      targetLang: rec.target_lang ?? null,
      createdAt: rec.created_at ?? null,
      expiresAt: effectiveArtifactExpiresAt(rec.created_at, retentionDays) ?? rec.expires_at ?? null,
      downloadUrl: `/artifacts/${encodeURIComponent(id)}/download`,
      available: true,
    };
  });

  app.get('/artifacts/:id/download', { schema: { params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } } } }, async (req, reply) => {
    const dec = decodeArtifactKey((req.params as { id: string }).id, sanitizeName);
    if (!dec) { reply.code(400); return { error: 'invalid artifact id' }; }
    let rec: ArtifactRow | undefined;
    try { rec = getArtifactByIdOrFileName(storage.db, dec); } catch (e) { logSwallowed('ops-routes.ts', e); }
    if (!rec || rec.deleted_at) { reply.code(404); return { error: 'not found' }; }
    const now = Date.now();
    const retentionDays = normalizeArtifactRetentionDays(getRetentionDays(storage, 'artifactRetentionDays', ARTIFACT_RETENTION_DEFAULT));
    if (isArtifactExpired(rec, now, retentionDays)) { reply.code(404); return { error: 'not found' }; }
    const fileName = sanitizeName(rec.file_name ?? dec);
    const fp = safeOutputPath(rec.file_path ?? fileName);
    if (!fp) { reply.code(400); return { error: 'invalid path' }; }
    let st: Awaited<ReturnType<typeof stat>>;
    try {
      st = await stat(fp);
      if (!st.isFile()) { reply.code(404); return { error: 'not found' }; }
    } catch (e) {
      const code = (e as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') { reply.code(404); return { error: 'not found' }; }
      logSwallowed('ops-routes.ts', e);
      reply.code(500);
      return { error: 'failed to read artifact' };
    }
    const ext = artifactExtension(fileName);
    const contentType = ext === 'json' ? 'application/json; charset=utf-8'
      : ext === 'txt' ? 'text/plain; charset=utf-8'
        : ext === 'zip' ? 'application/zip' : 'application/octet-stream';
    reply.header('Content-Type', contentType);
    reply.header('Content-Length', String(st.size));
    reply.header('Content-Disposition', artifactContentDisposition(fileName));
    reply.header('Cache-Control', 'private, no-store');
    return reply.send(createReadStream(fp));
  });

  app.post('/artifacts', { schema: { body: { type: 'object', properties: { sourceFileName: { type: 'string' }, source_file_name: { type: 'string' }, fileName: { type: 'string' }, filename: { type: 'string' }, file_name: { type: 'string' }, lang: { type: 'string' }, suffix: { type: 'string' }, filePath: { type: 'string' }, file_path: { type: 'string' }, taskId: { type: 'string' }, task_id: { type: 'string' }, taskName: { type: 'string' }, task_name: { type: 'string' }, targetLang: { type: 'string' }, target_lang: { type: 'string' }, id: { type: 'string' }, kind: { type: 'string' }, sizeBytes: { type: 'number' }, size_bytes: { type: 'number' } } } } }, async (req, reply) => {
    const body = (req.body ?? null) as {
      sourceFileName?: unknown; source_file_name?: unknown; fileName?: unknown; filename?: unknown; file_name?: unknown;
      lang?: unknown; suffix?: unknown; filePath?: unknown; file_path?: unknown;
      taskId?: unknown; task_id?: unknown; taskName?: unknown; task_name?: unknown;
      targetLang?: unknown; target_lang?: unknown; sizeBytes?: unknown; size_bytes?: unknown;
      id?: unknown; kind?: unknown;
    } | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      reply.code(400);
      return { error: 'request body must be an object' };
    }
    if (body.id !== undefined) {
      reply.code(400);
      return { error: 'id is generated by the server' };
    }
    const rawSource = body.sourceFileName ?? body.source_file_name ?? body.fileName ?? body.filename ?? body.file_name;
    if (typeof rawSource !== 'string' || !rawSource.trim()) {
      reply.code(400);
      return { error: 'sourceFileName is required' };
    }
    const sourceFileName = sanitizeName(rawSource);
    if (!sourceFileName) {
      reply.code(400);
      return { error: 'invalid sourceFileName' };
    }
    const rawLang = body.lang ?? body.suffix ?? 'zh';
    if (typeof rawLang !== 'string') {
      reply.code(400);
      return { error: 'lang must be a string' };
    }
    const lang = sanitizeName(rawLang) || 'zh';
    const rawFileName = body.fileName ?? body.filename ?? body.file_name ?? `${sourceFileName}.${lang}`;
    if (typeof rawFileName !== 'string') {
      reply.code(400);
      return { error: 'fileName must be a string' };
    }
    const fileName = sanitizeName(rawFileName);
    if (!fileName) {
      reply.code(400);
      return { error: 'invalid fileName' };
    }
    const rawPath = body.filePath ?? body.file_path ?? `data/output/${fileName}`;
    if (typeof rawPath !== 'string') {
      reply.code(400);
      return { error: 'invalid path' };
    }
    const filePath = safeOutputPath(rawPath);
    if (!filePath) {
      reply.code(400);
      return { error: 'invalid path' };
    }
    let st: Awaited<ReturnType<typeof stat>>;
    try {
      st = await stat(filePath);
      if (!st.isFile()) {
        reply.code(400);
        return { error: 'artifact file not found' };
      }
    } catch (e) {
      const code = (e as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        reply.code(400);
        return { error: 'artifact file not found' };
      }
      logSwallowed('ops-routes.ts', e);
      reply.code(500);
      return { error: 'failed to read artifact file' };
    }
    let taskId: string | null = null;
    const rawTaskId = body.taskId ?? body.task_id;
    if (rawTaskId !== undefined && rawTaskId !== null) {
      if (typeof rawTaskId !== 'string') {
        reply.code(400);
        return { error: 'taskId must be a string' };
      }
      taskId = sanitizeName(rawTaskId) || null;
    }
    const rawTaskName = body.taskName ?? body.task_name;
    if (rawTaskName !== undefined && rawTaskName !== null && typeof rawTaskName !== 'string') {
      reply.code(400);
      return { error: 'taskName must be a string' };
    }
    const taskName = typeof rawTaskName === 'string' ? rawTaskName.trim().slice(0, 200) : null;
    const rawTargetLang = body.targetLang ?? body.target_lang ?? lang;
    if (typeof rawTargetLang !== 'string' || !sanitizeName(rawTargetLang)) {
      reply.code(400);
      return { error: 'invalid targetLang' };
    }
    const targetLang = sanitizeName(rawTargetLang);
    const kind = body.kind ?? 'final';
    if (kind !== 'final') {
      reply.code(400);
      return { error: 'kind must be final' };
    }
    const now = Date.now();
    const retentionDays = normalizeArtifactRetentionDays(getRetentionDays(storage, 'artifactRetentionDays', ARTIFACT_RETENTION_DEFAULT));
    const expiresAt = now + retentionDays * 86400000;
    const id = `artifact-${now}-${randomUUID().slice(0, 8)}`;
    try {
      upsertArtifact(storage.db, {
        id, taskId: taskId as string, taskName: taskName as string, fileName, filePath, kind,
        targetLang, sizeBytes: st.size, sourceFileName, createdAt: now, expiresAt, deletedAt: null,
      });
    } catch (e) {
      logSwallowed('ops-routes.ts', e);
      reply.code(500);
      return { error: 'failed to save artifact' };
    }
    return { ok: true, id, fileName, sizeBytes: st.size, expiresAt };
  });

  app.delete('/artifacts/:id', { schema: { params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } } } }, async (req, reply) => {
    const dec = decodeArtifactKey((req.params as { id: string }).id, sanitizeName);
    if (!dec) { reply.code(400); return { error: 'invalid artifact id' }; }
    let rec: ArtifactRow | undefined;
    try { rec = getArtifactById(storage.db, dec); } catch (e) { logSwallowed('ops-routes.ts', e); }
    if (!rec || rec.deleted_at) { reply.code(404); return { error: 'not found' }; }
    const recordId = String(rec.id ?? dec);
    const fileName = sanitizeName(rec.file_name ?? dec);
    const fp = safeOutputPath(rec.file_path ?? fileName);
    if (fp) {
      let shared = false;
      try {
        shared = listArtifactFileRefs(storage.db, recordId).some((ref) => safeOutputPath(ref.file_path ?? ref.file_name) === fp);
      } catch (e) { logSwallowed('ops-routes.ts', e); }
      if (!shared) {
        try {
          await unlink(fp);
        } catch (e) {
          const code = (e as NodeJS.ErrnoException | null)?.code;
          if (code !== 'ENOENT') {
            logSwallowed('ops-routes.ts', e);
            reply.code(500);
            return { error: 'failed to delete artifact file' };
          }
        }
      }
    }
    let deleted = false;
    try {
      deleteArtifactById(storage.db, recordId);
      deleted = true;
    } catch (e) { logSwallowed('ops-routes.ts', e); }
    if (!deleted) {
      reply.code(500);
      return { error: 'failed to delete artifact record' };
    }
    return { ok: true, id: recordId };
  });

  // 保留期设置：只接受 1..3650 的整数，与清理/列表/详情/下载使用同一规范值。
  app.get('/settings/artifacts', async () => ({
    retentionDays: normalizeArtifactRetentionDays(getRetentionDays(storage, 'artifactRetentionDays', ARTIFACT_RETENTION_DEFAULT)),
  }));
  app.post('/settings/artifacts', { schema: { body: { type: 'object', required: ['retentionDays'], properties: { retentionDays: { type: 'number' } }, additionalProperties: false } } }, async (req, reply) => {
    const body = (req.body ?? null) as { retentionDays?: unknown; retention_days?: unknown } | null;
    const n = body?.retentionDays;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > ARTIFACT_RETENTION_MAX) {
      reply.code(400);
      return { error: `retentionDays must be an integer between 1 and ${ARTIFACT_RETENTION_MAX}` };
    }
    try {
      setSetting('artifactRetentionDays', String(n));
    } catch (e) {
      logSwallowed('ops-routes.ts', e);
      reply.code(500);
      return { error: 'failed to save artifact retention' };
    }
    return {
      ok: true,
      retentionDays: normalizeArtifactRetentionDays(getRetentionDays(storage, 'artifactRetentionDays', ARTIFACT_RETENTION_DEFAULT)),
    };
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
      try { logger.info({ scope: 'settings', defaultTargetLang: saved }, 'default target language updated'); } catch (e) { logSwallowed('ops-routes.ts', e); }
      return { ok: true, targetLang: saved };
    } catch (e) {
      logSwallowed('ops-routes.ts', e);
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
      logSwallowed('ops-routes.ts', e);
      reply.code(500);
      return { error: 'failed to save code filter setting' };
    }
    try { logger.info({ scope: 'settings', codeSnippetFilter: body.enabled }, 'code snippet filter updated'); } catch (e) { logSwallowed('ops-routes.ts', e); }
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
