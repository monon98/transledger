/**
 * 守护进程路由（运维域·产物）：产物列表/详情/下载/登记/删除与产物保留期设置。
 * 由 ops-routes.ts 组装依赖后注册，行为与原内嵌实现保持一致。
 */

import type { FastifyInstance } from 'fastify';
import { createReadStream, existsSync } from 'node:fs';
import { stat, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import type { Storage } from '../../../../infrastructure/storage/storage.js';
import { logSwallowed } from '../../../../infrastructure/logging/logger.js';
import { listActiveArtifacts, getArtifactById, getArtifactByIdOrFileName, upsertArtifact, deleteArtifactById, listArtifactFileRefs, effectiveArtifactExpiresAt, isArtifactExpired, normalizeArtifactRetentionDays, ARTIFACT_RETENTION_DEFAULT, ARTIFACT_RETENTION_MAX } from '../../../../infrastructure/storage/repositories/artifacts.js';
import { decodeArtifactKey, artifactExtension, artifactContentDisposition, parseArtifactListQuery, type ArtifactRow } from './ops-artifact-helpers.js';
import { pathParamsSchema } from '../../schemas/common.js';

export interface OpsArtifactRouteDeps {
  app: FastifyInstance;
  storage: Storage;
  sanitizeName: (value: unknown) => string;
  safeOutputPath: (input: unknown) => string | null;
  setSetting: (key: string, value: string) => void;
  getRetentionDays: (storage: Storage, key: string, def: number) => number;
}

export function registerOpsArtifactRoutes({ app, storage, sanitizeName, safeOutputPath, setSetting, getRetentionDays }: OpsArtifactRouteDeps): void {
  // 产物管理路由：列表/到期判定统一按“创建时间 + 当前保留期”，外部接口不再维护第二套 stored 到期语义。
  const artifactListQuerySchema = {
    type: 'object',
    properties: {
      limit: { type: 'string', description: '每页条数，默认 20，范围 1–100（别名 pageSize/page_size）' },
      pageSize: { type: 'string', description: '每页条数别名，范围 1–100（同 limit）' },
      page_size: { type: 'string', description: 'pageSize 的 snake_case 别名' },
      offset: { type: 'string', description: '非负安全整数；传 offset 时优先于 page' },
      page: { type: 'string', description: '页码，从 1 开始' },
      taskId: { type: 'string', description: '按任务 ID 精确筛选' },
      task_id: { type: 'string', description: 'taskId 的 snake_case 别名' },
      lang: { type: 'string', description: '目标语言精确匹配，不区分大小写' },
      format: { type: 'string', description: 'all/json/txt/zip/other' },
      ext: { type: 'string', description: 'format 的别名' },
      q: { type: 'string', description: '对 id、任务 ID、任务名、产物文件名、源文件名做不区分大小写的字面包含匹配' },
    },
  };
  app.get('/artifacts', { schema: { tags: ['运行维护'], summary: '分页查询产物', description: '仅返回仍处于当前保留期内的产物；返回 {items,total,limit,offset,page,pageSize,hasMore,retentionDays}。', querystring: artifactListQuerySchema } }, async (req, reply) => {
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

  app.get('/artifacts/:id', { schema: { tags: ['运行维护'], summary: '查询产物详情', params: pathParamsSchema('id') } }, async (req, reply) => {
    const dec = decodeArtifactKey((req.params as { id: string }).id, sanitizeName);
    if (!dec) { reply.code(400); return { error: 'invalid artifact id' }; }
    let rec: ArtifactRow | undefined;
    try { rec = getArtifactByIdOrFileName(storage.db, dec); } catch (e) { logSwallowed('ops-artifact-routes.ts', e); }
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
      logSwallowed('ops-artifact-routes.ts', e);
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

  app.get('/artifacts/:id/download', { schema: { tags: ['运行维护'], summary: '下载产物文件', params: pathParamsSchema('id') } }, async (req, reply) => {
    const dec = decodeArtifactKey((req.params as { id: string }).id, sanitizeName);
    if (!dec) { reply.code(400); return { error: 'invalid artifact id' }; }
    let rec: ArtifactRow | undefined;
    try { rec = getArtifactByIdOrFileName(storage.db, dec); } catch (e) { logSwallowed('ops-artifact-routes.ts', e); }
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
      logSwallowed('ops-artifact-routes.ts', e);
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

  app.post('/artifacts', { schema: { tags: ['运行维护'], summary: '登记产物记录', body: { type: 'object', properties: { sourceFileName: { type: 'string', description: '源文件名（含扩展名）；与 source_file_name/fileName 等同义，优先级最高' }, source_file_name: { type: 'string', description: 'sourceFileName 的 snake_case 别名' }, fileName: { type: 'string', description: '产物文件名；缺省为 sourceFileName.lang' }, filename: { type: 'string', description: 'fileName 的兼容别名' }, file_name: { type: 'string', description: 'fileName 的 snake_case 别名' }, lang: { type: 'string', description: '语言代码，用于拼接默认产物名后缀；缺省 zh' }, suffix: { type: 'string', description: 'lang 的兼容别名' }, filePath: { type: 'string', description: '产物文件路径（须指向允许输出目录内的已存在文件）；缺省 data/output/fileName' }, file_path: { type: 'string', description: 'filePath 的 snake_case 别名' }, taskId: { type: 'string', description: '关联任务 ID（可选）' }, task_id: { type: 'string', description: 'taskId 的 snake_case 别名' }, taskName: { type: 'string', description: '关联任务显示名（可选，最长 200 字符）' }, task_name: { type: 'string', description: 'taskName 的 snake_case 别名' }, targetLang: { type: 'string', description: '产物目标语言；缺省取 lang' }, target_lang: { type: 'string', description: 'targetLang 的 snake_case 别名' }, id: { type: 'string', description: '产物 ID 由服务端生成；请求中传入该字段返回 400' }, kind: { type: 'string', description: '产物类型；当前仅允许 final' }, sizeBytes: { type: 'number', description: '兼容字段（当前忽略，大小以磁盘文件实际值为准）' }, size_bytes: { type: 'number', description: 'sizeBytes 的 snake_case 别名' } } } } }, async (req, reply) => {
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
      logSwallowed('ops-artifact-routes.ts', e);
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
      logSwallowed('ops-artifact-routes.ts', e);
      reply.code(500);
      return { error: 'failed to save artifact' };
    }
    return { ok: true, id, fileName, sizeBytes: st.size, expiresAt };
  });

  app.delete('/artifacts/:id', { schema: { tags: ['运行维护'], summary: '删除产物', params: pathParamsSchema('id') } }, async (req, reply) => {
    const dec = decodeArtifactKey((req.params as { id: string }).id, sanitizeName);
    if (!dec) { reply.code(400); return { error: 'invalid artifact id' }; }
    let rec: ArtifactRow | undefined;
    try { rec = getArtifactById(storage.db, dec); } catch (e) { logSwallowed('ops-artifact-routes.ts', e); }
    if (!rec || rec.deleted_at) { reply.code(404); return { error: 'not found' }; }
    const recordId = String(rec.id ?? dec);
    const fileName = sanitizeName(rec.file_name ?? dec);
    const fp = safeOutputPath(rec.file_path ?? fileName);
    if (fp) {
      let shared = false;
      try {
        shared = listArtifactFileRefs(storage.db, recordId).some((ref) => safeOutputPath(ref.file_path ?? ref.file_name) === fp);
      } catch (e) { logSwallowed('ops-artifact-routes.ts', e); }
      if (!shared) {
        try {
          await unlink(fp);
        } catch (e) {
          const code = (e as NodeJS.ErrnoException | null)?.code;
          if (code !== 'ENOENT') {
            logSwallowed('ops-artifact-routes.ts', e);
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
    } catch (e) { logSwallowed('ops-artifact-routes.ts', e); }
    if (!deleted) {
      reply.code(500);
      return { error: 'failed to delete artifact record' };
    }
    return { ok: true, id: recordId };
  });

  // 保留期设置：只接受 1..3650 的整数，与清理/列表/详情/下载使用同一规范值。
  app.get('/settings/artifacts', { schema: { tags: ['运行维护'], summary: '查询产物保留期', description: '返回 {retentionDays}，默认 7 天，范围 1–3650。' } }, async () => ({
    retentionDays: normalizeArtifactRetentionDays(getRetentionDays(storage, 'artifactRetentionDays', ARTIFACT_RETENTION_DEFAULT)),
  }));
  app.post('/settings/artifacts', { schema: { tags: ['运行维护'], summary: '设置产物保留期', body: { type: 'object', required: ['retentionDays'], properties: { retentionDays: { type: 'number', description: '产物保留天数，1–3650 的整数，默认 7' } }, additionalProperties: false } } }, async (req, reply) => {
    const body = (req.body ?? null) as { retentionDays?: unknown; retention_days?: unknown } | null;
    const n = body?.retentionDays;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > ARTIFACT_RETENTION_MAX) {
      reply.code(400);
      return { error: `retentionDays must be an integer between 1 and ${ARTIFACT_RETENTION_MAX}` };
    }
    try {
      setSetting('artifactRetentionDays', String(n));
    } catch (e) {
      logSwallowed('ops-artifact-routes.ts', e);
      reply.code(500);
      return { error: 'failed to save artifact retention' };
    }
    return {
      ok: true,
      retentionDays: normalizeArtifactRetentionDays(getRetentionDays(storage, 'artifactRetentionDays', ARTIFACT_RETENTION_DEFAULT)),
    };
  });
}
