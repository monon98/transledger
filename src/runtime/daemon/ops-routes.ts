/**
 * 守护进程路由（运维域）：审计日志与导出、产物管理、保留期/并发设置、日志查看与刷新。
 * 由 routes.ts 的 registerRoutes 调用，行为与原内嵌实现保持一致。
 */

import type { FastifyInstance } from 'fastify';
import type { Storage } from '../../infrastructure/storage/storage.js';
import { env } from '../../infrastructure/config/env.js';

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

export function registerOpsRoutes({ app, storage, sanitizeName, safeOutputPath, setSetting, getRetentionDays, getEntryConcurrency }: OpsRouteDeps): void {
  app.get('/audit', async () => storage.db.prepare('SELECT * FROM audit_log ORDER BY ts DESC LIMIT 100').all());
  app.get('/audit/export', async (req, reply) => {
    const rows = storage.db.prepare('SELECT * FROM audit_log ORDER BY ts DESC').all() as unknown as { id: unknown; ts: unknown; action: unknown; detail?: unknown }[];
    const csv = ['id,ts,action,detail', ...rows.map((r) => `${r.id},${r.ts},"${r.action}","${String(r.detail ?? '').replace(/"/g, '""')}"`)].join('\\n');
    reply.header('Content-Type', 'text/csv');
    reply.header('Content-Disposition', 'attachment; filename="audit.csv"');
    return csv;
  });

  // 产物管理路由
  app.get('/artifacts', async (req: import('fastify').FastifyRequest<{ Querystring: { taskId?: string; task_id?: string; page?: string; pageSize?: string; page_size?: string; limit?: string; offset?: string } }>) => {
    const taskId = sanitizeName(req.query?.taskId ?? req.query?.task_id);
    const page = Number(req.query?.page ?? 1) || 1;
    const pageSize = Number(req.query?.pageSize ?? req.query?.page_size ?? req.query?.limit ?? 50) || 50;
    const limit = Number(req.query?.limit ?? pageSize) || pageSize;
    const offset = Number(req.query?.offset ?? ((page - 1) * pageSize)) || 0;
    const now = Date.now();
    // 仅展示 DB 已登记且未删除、未过期的产物
    const rows = storage.db.prepare('SELECT * FROM artifacts WHERE deleted_at IS NULL AND expires_at > ?').all(now) as unknown as {
      id: unknown; task_id?: unknown; task_name?: unknown; file_name: unknown; file_path?: unknown;
      size_bytes?: unknown; target_lang?: unknown; created_at: unknown; expires_at: unknown; deleted_at?: unknown;
    }[];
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

  app.get('/artifacts/:id', async (req, reply) => {
    const dec = sanitizeName(decodeURIComponent((req.params as { id: string }).id));
    let rec: ArtifactRow | undefined = undefined;
    try { rec = storage.db.prepare('SELECT * FROM artifacts WHERE id=? OR file_name=?').get(dec, dec) as unknown as ArtifactRow | undefined; } catch {}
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

  app.get('/artifacts/:id/download', async (req, reply) => {
    const dec = sanitizeName(decodeURIComponent((req.params as { id: string }).id));
    let rec: ArtifactRow | undefined = undefined;
    try { rec = storage.db.prepare('SELECT * FROM artifacts WHERE id=? OR file_name=?').get(dec, dec) as unknown as ArtifactRow | undefined; } catch {}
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

  app.post('/artifacts', async (req, reply) => {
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
    storage.db.prepare('INSERT OR REPLACE INTO artifacts (id, task_id, task_name, file_name, file_path, kind, target_lang, size_bytes, source_file_name, created_at, expires_at, deleted_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, taskId as string, taskName as string, fileName, filePath, String(body?.kind ?? 'final'), targetLang as string, Number(sizeBytes ?? 0) || 0, sourceFileName, now, now + retentionDays * 86400000, null);
    return { ok: true, id, fileName, expiresAt: now + retentionDays * 86400000 };
  });

  app.delete('/artifacts/:id', async (req) => {
    const dec = sanitizeName(decodeURIComponent((req.params as { id: string }).id));
    let rec: ArtifactRow | undefined = undefined;
    try { rec = storage.db.prepare('SELECT * FROM artifacts WHERE id=? OR file_name=?').get(dec, dec) as unknown as ArtifactRow | undefined; } catch {}
    const fileName = rec ? sanitizeName(rec.file_name ?? dec) : dec;
    const fp = rec ? safeOutputPath(rec.file_path ?? fileName) : safeOutputPath(fileName);
    if (fp) {
      try { const { unlink } = await import('node:fs/promises'); await unlink(fp); } catch {}
    }
    try { storage.db.prepare('UPDATE artifacts SET deleted_at=? WHERE id=? OR file_name=?').run(Date.now(), dec, dec); } catch {}
    try { storage.db.prepare('DELETE FROM artifacts WHERE id=? OR file_name=?').run(dec, dec); } catch {}
    return { ok: true };
  });

  // 保留期设置
  app.get('/settings/artifacts', async () => ({ retentionDays: getRetentionDays(storage, 'artifactRetentionDays', 7) }));
  app.post('/settings/artifacts', async (req) => {
    const body = (req.body ?? null) as { retentionDays?: unknown; retention_days?: unknown } | null;
    const n = Number(body?.retentionDays ?? body?.retention_days);
    if (Number.isFinite(n) && n > 0) setSetting('artifactRetentionDays', String(Math.floor(n)));
    return { retentionDays: getRetentionDays(storage, 'artifactRetentionDays', 7) };
  });
  app.get('/settings/entry-concurrency', async () => ({ value: getEntryConcurrency() }));
  app.post('/settings/entry-concurrency', async (req) => {
    const v = Math.max(1, Math.min(200, Math.floor(Number((req.body as { value?: unknown } | null)?.value)) || 5));
    try { storage.db.prepare("INSERT INTO app_settings (key, value, updated_at) VALUES ('entryConcurrency', ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at").run(String(v), Date.now()); } catch {}
    return { ok: true, value: v };
  });
  app.get('/settings/logs', async () => ({ retentionDays: getRetentionDays(storage, 'logRetentionDays', 30) }));
  app.post('/settings/logs', async (req) => {
    const body = (req.body ?? null) as { retentionDays?: unknown; retention_days?: unknown } | null;
    const n = Number(body?.retentionDays ?? body?.retention_days);
    if (Number.isFinite(n) && n > 0) setSetting('logRetentionDays', String(Math.floor(n)));
    return { retentionDays: getRetentionDays(storage, 'logRetentionDays', 30) };
  });

  // 日志：支持 date 查询与分批
  app.post('/logs/refresh', async () => {
    try {
      const { readFile } = await import('node:fs/promises');
      const content = await readFile(env.LOG_PATH, 'utf8');
      const lines = content.split('\n');
      return { ok: true, count: lines.length };
    } catch { return { ok: true, count: 0 }; }
  });

  app.get('/logs', async (req: import('fastify').FastifyRequest<{ Querystring: { date?: string; limit?: string; offset?: string; q?: string; level?: string; tail?: string } }>) => {
    const date = req.query?.date;
    const hasPaging = req.query?.limit !== undefined || req.query?.offset !== undefined || date !== undefined || req.query?.q !== undefined || req.query?.level !== undefined || req.query?.tail !== undefined;
    const tail = req.query?.tail === '1' || req.query?.tail === 'true';
    const limit = Number(req.query?.limit ?? 100) || 100;
    const offset = Number(req.query?.offset ?? 0) || 0;
    try {
      const { readFile } = await import('node:fs/promises');
      const content = await readFile(env.LOG_PATH, 'utf8');
      let lines = content.split('\n');
      if (date) {
        // 纯文本行含 ISO 日期字符串；pino JSON 行只有 epoch 毫秒 time 字段——两种都匹配当日（本地时区）
        const dayStart = new Date(`${date}T00:00:00`).getTime();
        const dayEndDate = new Date(dayStart);
        dayEndDate.setDate(dayEndDate.getDate() + 1);
        const dayEnd = dayEndDate.getTime();
        lines = lines.filter(l => {
          if (l.includes(String(date))) return true;
          const m = l.match(/"time":(\d{10,})/);
          if (!m) return false;
          const t = Number(m[1]);
          return Number.isFinite(t) && t >= dayStart && t < dayEnd;
        });
      }
      const q = req.query?.q ? String(req.query.q).toLowerCase() : '';
      if (q) lines = lines.filter(l => l.toLowerCase().includes(q));
      const levelRaw = req.query?.level ? String(req.query.level).toLowerCase() : '';
      if (levelRaw && levelRaw !== 'all') {
        // pino 级别：trace10 debug20 info30 warn40 error50 fatal60；level 参数表示最低级别（及以上）
        const levelMap: Record<string, number> = { trace: 10, debug: 20, info: 30, warn: 40, error: 50, fatal: 60 };
        const minLevel = levelMap[levelRaw] ?? (Number.isFinite(Number(levelRaw)) ? Number(levelRaw) : NaN);
        if (Number.isFinite(minLevel)) {
          lines = lines.filter(l => {
            const m = l.match(/"level":(\d{1,3})/);
            return !!m && Number(m[1]) >= minLevel;
          });
        }
      }
      const total = lines.length;
      const page = tail ? lines.slice(-limit) : lines.slice(offset, offset + limit);
      if (!hasPaging) {
        return lines.slice(-100);
      }
      return { date: date ?? null, lines: page, total, offset, limit };
    } catch {
      if (!hasPaging) return [];
      return { date: date ?? null, lines: [], total: 0, offset, limit };
    }
  });
}
