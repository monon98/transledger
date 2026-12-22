// 产物管理页的纯数据解析与显示规则，便于在不依赖 DOM 的单元测试中验证。

export const ARTIFACT_PAGE_SIZES = [10, 20, 50, 100] as const;
export const ARTIFACT_PREFS_KEY = 'translate.artifactsPrefs.v1';
export const ARTIFACT_RETENTION_DEFAULT = 7;
export const ARTIFACT_RETENTION_MAX = 3650;
export const ARTIFACT_FORMATS: Array<{ value: string; label: string }> = [
  { value: 'all', label: '全部类型' },
  { value: 'json', label: 'JSON' },
  { value: 'txt', label: 'TXT' },
  { value: 'zip', label: 'ZIP' },
  { value: 'other', label: '其他' },
];

export interface ArtifactPrefs {
  pageSize: number;
  format: string;
}

export const DEFAULT_ARTIFACT_PREFS: ArtifactPrefs = { pageSize: 20, format: 'all' };

export interface ArtifactItem {
  id: string;
  taskId: string | null;
  taskName: string | null;
  fileName: string;
  sourceFileName: string;
  kind: string;
  sizeBytes: number;
  targetLang: string | null;
  createdAt: number | null;
  expiresAt: number | null;
  downloadUrl: string;
  available: boolean;
}

export interface ArtifactListResult {
  items: ArtifactItem[];
  total: number;
  limit: number;
  offset: number;
  page: number;
  pageSize: number;
  hasMore: boolean;
  retentionDays: number;
}

export interface ArtifactRetentionResult {
  saved: boolean;
  retentionDays: number;
}

export type ArtifactRetentionValidation =
  | { ok: true; value: number }
  | { ok: false; error: string };

export interface ArtifactStatus {
  key: 'available' | 'missing' | 'expired';
  label: string;
  hint: string;
}

function recordOf(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function finiteNumber(value: unknown): number | null {
  const n = typeof value === 'number' ? value : (typeof value === 'string' && value.trim() ? Number(value) : NaN);
  return Number.isFinite(n) ? n : null;
}

function nullableString(value: unknown): string | null {
  if (value == null) return null;
  const s = String(value).trim();
  return s || null;
}

export function serializeArtifactPrefs(prefs: ArtifactPrefs): string {
  return JSON.stringify({ pageSize: prefs.pageSize, format: prefs.format });
}

export function parseArtifactPrefs(raw: string | null | undefined): ArtifactPrefs {
  if (!raw) return { ...DEFAULT_ARTIFACT_PREFS };
  try {
    const value = recordOf(JSON.parse(raw));
    const pageSize = Number(value.pageSize);
    const format = String(value.format ?? 'all');
    return {
      pageSize: (ARTIFACT_PAGE_SIZES as readonly number[]).includes(pageSize) ? pageSize : DEFAULT_ARTIFACT_PREFS.pageSize,
      format: ARTIFACT_FORMATS.some((item) => item.value === format) ? format : DEFAULT_ARTIFACT_PREFS.format,
    };
  } catch {
    return { ...DEFAULT_ARTIFACT_PREFS };
  }
}

export function validateArtifactRetentionInput(raw: unknown): ArtifactRetentionValidation {
  const text = String(raw ?? '').trim();
  if (!text) return { ok: false, error: '请输入产物保留天数（1–3650 的整数）' };
  if (!/^\d+$/.test(text)) return { ok: false, error: '保留期必须是整数天数，不支持小数、负数或其他字符' };
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < 1 || value > ARTIFACT_RETENTION_MAX) {
    return { ok: false, error: `保留期必须是 1–${ARTIFACT_RETENTION_MAX} 之间的整数天数` };
  }
  return { ok: true, value };
}

export function parseArtifactRetentionResponse(raw: unknown): ArtifactRetentionResult {
  const value = recordOf(raw);
  const days = finiteNumber(value.retentionDays);
  if (days === null || !Number.isInteger(days) || days < 1 || days > ARTIFACT_RETENTION_MAX) {
    return { saved: false, retentionDays: ARTIFACT_RETENTION_DEFAULT };
  }
  return { saved: value.ok !== false, retentionDays: days };
}

export function parseArtifactItem(raw: unknown): ArtifactItem | null {
  const value = recordOf(raw);
  const id = nullableString(value.id);
  const fileName = nullableString(value.fileName);
  if (!id || !fileName) return null;
  const createdAt = finiteNumber(value.createdAt);
  const expiresAt = finiteNumber(value.expiresAt);
  const sizeBytes = finiteNumber(value.sizeBytes);
  return {
    id,
    taskId: nullableString(value.taskId),
    taskName: nullableString(value.taskName),
    fileName,
    sourceFileName: nullableString(value.sourceFileName) ?? fileName,
    kind: nullableString(value.kind) ?? 'final',
    sizeBytes: sizeBytes !== null && sizeBytes >= 0 ? sizeBytes : 0,
    targetLang: nullableString(value.targetLang),
    createdAt,
    expiresAt,
    downloadUrl: nullableString(value.downloadUrl) ?? `/artifacts/${encodeURIComponent(id)}/download`,
    available: value.available !== false,
  };
}

export function parseArtifactListResponse(raw: unknown): ArtifactListResult {
  const value = recordOf(raw);
  const rawItems = Array.isArray(value.items) ? value.items : [];
  const items: ArtifactItem[] = [];
  for (const entry of rawItems) {
    const item = parseArtifactItem(entry);
    if (item) items.push(item);
  }
  const rawTotal = finiteNumber(value.total);
  const total = rawTotal !== null && rawTotal >= 0 ? Math.floor(rawTotal) : items.length;
  const rawLimit = finiteNumber(value.limit ?? value.pageSize);
  const limit = rawLimit !== null && rawLimit >= 1 ? Math.floor(rawLimit) : DEFAULT_ARTIFACT_PREFS.pageSize;
  const rawOffset = finiteNumber(value.offset);
  const offset = rawOffset !== null && rawOffset >= 0 ? Math.floor(rawOffset) : 0;
  const rawPage = finiteNumber(value.page);
  const page = rawPage !== null && rawPage >= 1 ? Math.floor(rawPage) : Math.floor(offset / limit) + 1;
  const rawRetention = finiteNumber(value.retentionDays);
  const retentionDays = rawRetention !== null && rawRetention >= 1 ? Math.floor(rawRetention) : ARTIFACT_RETENTION_DEFAULT;
  return {
    items,
    total,
    limit,
    offset,
    page,
    pageSize: limit,
    hasMore: value.hasMore === true || offset + items.length < total,
    retentionDays,
  };
}

export function formatArtifactTime(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  const d = new Date(value);
  if (!Number.isFinite(d.getTime())) return '—';
  return d.toLocaleString('zh-CN', { hour12: false });
}

export function artifactTypeLabel(fileName: string): string {
  const ext = fileName.includes('.') ? fileName.slice(fileName.lastIndexOf('.') + 1).toUpperCase() : '';
  return ext || '其他';
}

export function artifactStatus(item: Pick<ArtifactItem, 'available' | 'expiresAt'>, now = Date.now()): ArtifactStatus {
  if (typeof item.expiresAt === 'number' && Number.isFinite(item.expiresAt) && item.expiresAt <= now) {
    return { key: 'expired', label: '已过期', hint: '已超过当前保留期，后台清理后记录会移除' };
  }
  if (!item.available) {
    return { key: 'missing', label: '文件缺失', hint: '磁盘文件不存在，无法下载；可删除该记录' };
  }
  return { key: 'available', label: '可下载', hint: '产物文件存在，可下载或提前删除' };
}

export function artifactExpiryHint(item: Pick<ArtifactItem, 'createdAt' | 'expiresAt'>, now = Date.now()): string {
  if (typeof item.expiresAt !== 'number' || !Number.isFinite(item.expiresAt)) return '到期时间未知';
  const remaining = item.expiresAt - now;
  if (remaining <= 0) return '已到期';
  const days = Math.floor(remaining / 86400000);
  if (days >= 1) return `剩余约 ${days} 天`;
  const hours = Math.max(1, Math.floor(remaining / 3600000));
  return `剩余约 ${hours} 小时`;
}

export function artifactTaskText(item: Pick<ArtifactItem, 'taskId' | 'taskName'>): { name: string; id: string } {
  return { name: item.taskName ?? '', id: item.taskId ?? '' };
}

export function artifactSummaryText(result: Pick<ArtifactListResult, 'total' | 'items' | 'offset' | 'retentionDays'>, filtered: boolean): string {
  if (result.total === 0) return filtered ? '没有符合当前筛选条件的产物' : '当前没有保留中的产物';
  const start = result.total > 0 && result.items.length > 0 ? result.offset + 1 : result.offset;
  const end = result.offset + result.items.length;
  return `共 ${result.total} 条${filtered ? '匹配产物' : '保留中的产物'}，当前显示 ${start}–${end} 条；保留期 ${result.retentionDays} 天`;
}
