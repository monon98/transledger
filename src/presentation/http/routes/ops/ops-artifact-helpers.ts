/**
 * 运维域产物接口的参数解析与响应头辅助：列表查询校验、产物键解码、扩展名与 Content-Disposition。
 * 仅做无状态的输入规范化，行为与原 ops-routes 内嵌实现保持一致。
 */

type ArtifactRow = {
  id?: unknown; task_id?: unknown; task_name?: unknown; file_name?: unknown; file_path?: unknown;
  kind?: unknown; size_bytes?: unknown; source_file_name?: unknown; target_lang?: unknown; created_at?: unknown; expires_at?: unknown; deleted_at?: unknown;
};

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

export { ARTIFACT_DEFAULT_LIMIT, ARTIFACT_MAX_LIMIT, ARTIFACT_MAX_PAGE, parseArtifactListQuery, decodeArtifactKey, artifactExtension, artifactContentDisposition };
export type { ArtifactRow, ArtifactListQuery };
