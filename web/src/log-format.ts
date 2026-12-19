// 运行日志行的纯函数解析与显示模型（无 DOM 依赖，可单测）。
// 原始行始终保留用于复制/回退；结构化字段仅用于展示，不改写服务端返回。

export type LogLevelKey = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal' | 'unknown' | 'raw';

export interface LogField {
  key: string;
  value: string;
}

export interface LogEntry {
  raw: string;
  structured: boolean;
  time: number | null;
  timeText: string;
  level: LogLevelKey;
  levelText: string;
  levelNum: number | null;
  scope: string;
  message: string;
  fields: LogField[];
}

export interface LogPrefs {
  pageSize: number;
  search: string;
  level: string;
  allDates: boolean;
}

export const LOG_PAGE_SIZES = [20, 50, 100] as const;
export const LOG_FILTER_LEVELS = ['all', 'debug', 'info', 'warn', 'error'] as const;
export const DEFAULT_LOG_PREFS: Readonly<LogPrefs> = Object.freeze({ pageSize: 20, search: '', level: 'all', allDates: false });

const LEVEL_LABELS: Record<Exclude<LogLevelKey, 'unknown' | 'raw'>, string> = {
  trace: '跟踪',
  debug: '调试',
  info: '信息',
  warn: '警告',
  error: '错误',
  fatal: '严重',
};

function levelKey(num: number | null): Exclude<LogLevelKey, 'raw'> {
  if (num === null || !Number.isFinite(num) || num < 0) return 'unknown';
  if (num <= 10) return 'trace';
  if (num <= 20) return 'debug';
  if (num <= 30) return 'info';
  if (num <= 40) return 'warn';
  if (num <= 50) return 'error';
  return 'fatal';
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** 附加字段的单行可读文本：字符串原样展示，对象/数组用 JSON，避免 [object Object]。 */
export function formatFieldValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  if (value === null) return 'null';
  if (value === undefined) return '';
  if (isRecord(value) && typeof value.stack === 'string') {
    const name = typeof value.name === 'string' ? value.name : 'Error';
    const message = typeof value.message === 'string' ? value.message : '';
    const head = message ? `${name}: ${message}` : name;
    return `${head}\n${value.stack}`;
  }
  try {
    const text = JSON.stringify(value);
    return text === undefined ? String(value) : text;
  } catch (_) {
    return String(value);
  }
}

const pad = (value: number, width: number): string => String(value).padStart(width, '0');

/** 将毫秒时间按浏览器本地时区显示到毫秒；非有限值返回空串。 */
export function formatLogTime(ms: number): string {
  if (!Number.isFinite(ms)) return '';
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return '';
  return `${date.getFullYear()}-${pad(date.getMonth() + 1, 2)}-${pad(date.getDate(), 2)} ${pad(date.getHours(), 2)}:${pad(date.getMinutes(), 2)}:${pad(date.getSeconds(), 2)}.${pad(date.getMilliseconds(), 3)}`;
}

function readTime(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
    if (/^\d+(?:\.\d+)?$/.test(value.trim())) {
      const numeric = Number(value);
      if (Number.isFinite(numeric)) return numeric;
    }
  }
  return null;
}

/**
 * 解析一条 pino JSON 日志；非 JSON 行保留为原始文本。
 *
 * 注意：业务日志可能携带自定义 level 字段（例如 daemon 的 level:"low"），
 * JSON.parse 会覆盖 pino 的数字 level。因此数字级别优先从原始 JSON 文本中
 * 取第一个 `"level":<数字>`；自定义字符串字段仍作为附加字段展示。
 */
export function parseLogLine(line: string): LogEntry {
  const raw = line.replace(/\r$/, '');
  const trimmed = raw.trim();
  let record: Record<string, unknown> | null = null;
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isRecord(parsed)) record = parsed;
    } catch (_) { /* 截断或非 JSON：按原始文本展示 */ }
  }
  if (!record) {
    return {
      raw,
      structured: false,
      time: null,
      timeText: '',
      level: 'raw',
      levelText: '原始文本',
      levelNum: null,
      scope: '',
      message: trimmed,
      fields: [],
    };
  }

  const firstNumericLevel = /(?:^|[,{])\s*"level"\s*:\s*(\d+)\b/.exec(trimmed);
  let levelNum: number | null = firstNumericLevel ? Number(firstNumericLevel[1]) : null;
  if (levelNum === null && typeof record.level === 'number' && Number.isFinite(record.level)) levelNum = record.level;
  const key = levelKey(levelNum);
  const time = readTime(record.time);
  const scope = typeof record.scope === 'string' ? record.scope : '';
  let message: string;
  if (typeof record.msg === 'string') message = record.msg;
  else if (record.msg === undefined || record.msg === null) message = '';
  else message = formatFieldValue(record.msg);

  const fields: LogField[] = [];
  for (const fieldKey of Object.keys(record)) {
    if (fieldKey === 'time' || fieldKey === 'msg') continue;
    if (fieldKey === 'level' && typeof record.level === 'number') continue;
    if (fieldKey === 'scope' && typeof record.scope === 'string') continue;
    fields.push({ key: fieldKey, value: formatFieldValue(record[fieldKey]) });
  }

  return {
    raw,
    structured: true,
    time,
    timeText: time === null ? '' : formatLogTime(time),
    level: key,
    levelText: key === 'unknown' ? (levelNum === null ? '未知级别' : `级别 ${levelNum}`) : LEVEL_LABELS[key],
    levelNum,
    scope,
    message,
    fields,
  };
}

/** 将服务端 lines（或整段文本）解析为有效条目；跳过空行，保留原始顺序。 */
export function parseLogLines(input: string[] | string): LogEntry[] {
  const source = Array.isArray(input) ? input.flatMap((line) => line.split(/\r?\n/)) : input.split(/\r?\n/);
  const entries: LogEntry[] = [];
  for (const line of source) {
    if (!line || !line.trim()) continue;
    entries.push(parseLogLine(line));
  }
  return entries;
}

/** 当前页条目的级别计数（仅结构化级别；原始/未知文本不计入）。 */
export function countLogLevels(entries: LogEntry[]): Record<Exclude<LogLevelKey, 'unknown' | 'raw'>, number> {
  const counts = { trace: 0, debug: 0, info: 0, warn: 0, error: 0, fatal: 0 };
  for (const entry of entries) {
    if (entry.level === 'trace' || entry.level === 'debug' || entry.level === 'info' || entry.level === 'warn' || entry.level === 'error' || entry.level === 'fatal') {
      counts[entry.level]++;
    }
  }
  return counts;
}

function trimToLength(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) : text;
}

/** 清理从持久化读入的偏好；未知字段忽略，非法值回到默认值（搜索词按 200 字符截断）。 */
export function normalizeLogPrefs(raw: unknown): LogPrefs {
  const obj = isRecord(raw) ? raw : {};
  const size = Number(obj.pageSize);
  const pageSize = (LOG_PAGE_SIZES as readonly number[]).includes(size) ? size : DEFAULT_LOG_PREFS.pageSize;
  const level = typeof obj.level === 'string' && (LOG_FILTER_LEVELS as readonly string[]).includes(obj.level) ? obj.level : DEFAULT_LOG_PREFS.level;
  return {
    pageSize,
    search: typeof obj.search === 'string' ? trimToLength(obj.search, 200) : '',
    level,
    allDates: obj.allDates === true,
  };
}

/** 读取日志页偏好：优先 JSON 持久化；无有效 JSON 时回退旧键 logSearch/logLevel。 */
export function parseLogPrefs(raw: string | null, legacy: { search?: unknown; level?: unknown } = {}): LogPrefs {
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (isRecord(parsed)) return normalizeLogPrefs(parsed);
    } catch (_) { /* 损坏数据走旧键/默认值 */ }
  }
  return normalizeLogPrefs({
    search: typeof legacy.search === 'string' ? legacy.search : '',
    level: typeof legacy.level === 'string' ? legacy.level : 'all',
  });
}

/** 生成日志设置（GET /logs/settings） */
export function parseLogRetentionResponse(raw: unknown): number | null {
  if (!isRecord(raw)) return null;
  const value = raw.retentionDays;
  return typeof value === 'number' && Number.isFinite(value) && value >= 1 ? Math.floor(value) : null;
}

/** 解析保存保留期的响应：兼容历史 { retentionDays } 与新 { ok, retentionDays }。 */
export function parseLogRetentionSave(raw: unknown): number | null {
  const value = parseLogRetentionResponse(raw);
  if (!isRecord(raw) || raw.ok === false) return null;
  return value;
}
