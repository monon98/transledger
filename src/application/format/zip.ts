/**
 * 应用层：zip 压缩包导入/导出（格式注册表自动判定）。
 *
 * 一个 zip = 一个任务：遍历包内一层文件，逐个自动判定格式
 * （txt-<#>/txt-|||/txt-Tab/json-array/json-map），解析词条合并走正常翻译流程；
 * 导出时按原文件名、原格式逐个渲染重新打包。
 * 归属：`<#>`/`|||`/Tab 分隔与槽位是 txt 文档分隔语义；本模块只做归档容器与格式分发。
 */
import AdmZip from 'adm-zip';
import { parseTxt, renderTxt, sniffTxt, isTxtTemplate, type TxtTemplate } from './txt.js';

type ZipEntry = ReturnType<AdmZip['getEntries']>[number];

export const ZIP_LIMITS = {
  maxArchiveBytes: 20 * 1024 * 1024,
  maxFiles: 200,
  maxFileBytes: 10 * 1024 * 1024,
  maxTotalBytes: 100 * 1024 * 1024,
} as const;

export type ZipFileKind = 'txt-sep' | 'txt-pipe' | 'txt-tab' | 'json-array' | 'json-map';

export interface ZipFileRecord {
  name: string;
  kind: ZipFileKind;
  separator?: string;
  entryStart: number;
  entryCount: number;
  templateFile?: string;
  skeletonFile?: string;
}

export interface ZipManifest {
  format: 'zip';
  files: ZipFileRecord[];
}

export interface ZipFileReport {
  name: string;
  status: 'imported' | 'skipped';
  reason?: string;
  entries?: number;
}

export interface ZipEntryInput {
  source: string;
  target?: string;
  inGame?: boolean;
}

export interface ZipParsedFile {
  record: ZipFileRecord;
  entries: ZipEntryInput[];
  template?: TxtTemplate;
  skeleton?: unknown;
}

export interface ZipProcessResult {
  files: ZipParsedFile[];
  report: ZipFileReport[];
  totalEntries: number;
}

export class ZipImportError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = 'ZipImportError';
  }
}

const TEXT_SEPARATORS: Array<{ kind: ZipFileKind; separator: string }> = [
  { kind: 'txt-sep', separator: '<#>' },
  { kind: 'txt-pipe', separator: '|||' },
  { kind: 'txt-tab', separator: '\t' },
];

/** 自动判定单个文件格式：JSON 形状优先，其次按 txt 分隔符嗅探；都不匹配返回 null。 */
export function detectZipFileKind(text: string): { kind: ZipFileKind; separator?: string } | null {
  const trimmed = String(text ?? '').trim();
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      const value: unknown = JSON.parse(trimmed);
      if (Array.isArray(value)) {
        const ok = value.length > 0 && value.every((el) => typeof el === 'object' && el !== null
          && typeof (el as { source?: unknown }).source === 'string'
          && ((el as { target?: unknown }).target === undefined || typeof (el as { target?: unknown }).target === 'string'));
        if (ok) return { kind: 'json-array' };
      } else if (typeof value === 'object' && value !== null) {
        const entries = Object.entries(value as Record<string, unknown>);
        if (entries.length > 0 && entries.every(([, v]) => typeof v === 'string')) return { kind: 'json-map' };
      }
      return null;
    } catch {
      return null;
    }
  }
  for (const { kind, separator } of TEXT_SEPARATORS) {
    if (sniffTxt(text, separator)) return { kind, separator };
  }
  return null;
}

/** 解析单个已判定文件：txt 走现有 parseTxt；JSON 按形状提取词条并保留骨架。 */
export function parseZipFile(text: string): { kind: ZipFileKind; separator?: string; entries: ZipEntryInput[]; template?: TxtTemplate; skeleton?: unknown } | null {
  const detected = detectZipFileKind(text);
  if (!detected) return null;
  if (detected.kind === 'json-array') {
    const arr = JSON.parse(String(text).trim()) as Array<Record<string, unknown>>;
    const entries: ZipEntryInput[] = arr.map((el) => {
      const entry: ZipEntryInput = { source: String(el.source ?? '') };
      if (typeof el.target === 'string') entry.target = el.target;
      return entry;
    });
    return { kind: detected.kind, entries, skeleton: arr };
  }
  if (detected.kind === 'json-map') {
    const obj = JSON.parse(String(text).trim()) as Record<string, string>;
    const entries: ZipEntryInput[] = Object.entries(obj).map(([source, target]) => ({ source, target }));
    return { kind: detected.kind, entries, skeleton: obj };
  }
  const sep = detected.separator ?? '<#>';
  const parsed = parseTxt(text, { separator: sep });
  return {
    kind: detected.kind,
    separator: sep,
    entries: parsed.entries.map((e) => ({ source: e.source, ...(e.target !== undefined ? { target: e.target } : {}), ...(e.inGame ? { inGame: true } : {}) })),
    template: parsed.template,
  };
}


function normalizeEntryName(rawName: string): string {
  let name = String(rawName).replace(/\\/g, '/');
  while (name.startsWith('./')) name = name.slice(2);
  return name;
}

function entrySize(entry: ZipEntry): number {
  return Number(entry.header?.size ?? 0);
}

/**
 * 处理 zip 缓冲区：限额/安全校验 -> 一层筛选 -> 逐文件自动判定解析。
 * 整包级错误抛 ZipImportError（调用方转 400 提示）；单文件级问题进 report 并跳过。
 */
export function processZipBuffer(buffer: Buffer): ZipProcessResult {
  if (buffer.length > ZIP_LIMITS.maxArchiveBytes) {
    throw new ZipImportError('too-large', `压缩包超过 ${ZIP_LIMITS.maxArchiveBytes / 1024 / 1024}MB 上限`);
  }
  let zip: AdmZip;
  try {
    zip = new AdmZip(buffer);
  } catch {
    throw new ZipImportError('invalid-zip', '压缩包损坏或不是 zip 文件');
  }
  const rawEntries = zip.getEntries().filter((e) => !e.isDirectory);
  if (rawEntries.length > ZIP_LIMITS.maxFiles) {
    throw new ZipImportError('too-many-files', `包内文件数超过 ${ZIP_LIMITS.maxFiles} 上限`);
  }
  for (const entry of rawEntries) {
    const flags = (entry.header as { flags?: number }).flags;
    if (typeof flags === 'number' && (flags & 0x1) !== 0) {
      throw new ZipImportError('encrypted', '压缩包已加密，请解密后重新上传');
    }
  }
  const metas = rawEntries.map((entry) => ({ entry, name: normalizeEntryName(entry.entryName) }));
  for (const { name } of metas) {
    if (name.startsWith('/') || /^[a-zA-Z]:\//.test(name) || name.split('/').includes('..')) {
      throw new ZipImportError('path-traversal', `压缩包含不安全路径：${name}`);
    }
  }
  let stripPrefix = '';
  if (metas.length > 0 && metas.every((m) => m.name.includes('/'))) {
    const first = metas[0]?.name.split('/')[0] ?? '';
    if (first && metas.every((m) => m.name.split('/')[0] === first)) stripPrefix = `${first}/`;
  }
  const candidates = metas
    .map((m) => ({ entry: m.entry, name: stripPrefix && m.name.startsWith(stripPrefix) ? m.name.slice(stripPrefix.length) : m.name }))
    .filter((m) => m.name.length > 0 && !m.name.endsWith('/'));
  const seen = new Set<string>();
  for (const c of candidates) {
    if (seen.has(c.name)) throw new ZipImportError('duplicate-name', `压缩包存在重复文件名：${c.name}`);
    seen.add(c.name);
  }
  const totalBytes = candidates.reduce((sum, c) => sum + entrySize(c.entry), 0);
  if (totalBytes > ZIP_LIMITS.maxTotalBytes) {
    throw new ZipImportError('too-large', `解压总大小超过 ${ZIP_LIMITS.maxTotalBytes / 1024 / 1024}MB 上限`);
  }
  candidates.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const report: ZipFileReport[] = [];
  const files: ZipParsedFile[] = [];
  let totalEntries = 0;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for (const c of candidates) {
    if (c.name.includes('/')) {
      report.push({ name: c.name, status: 'skipped', reason: 'nested-path' });
      continue;
    }
    if (entrySize(c.entry) > ZIP_LIMITS.maxFileBytes) {
      report.push({ name: c.name, status: 'skipped', reason: 'file-too-large' });
      continue;
    }
    let buf: Buffer;
    try {
      buf = c.entry.getData();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/encrypt/i.test(msg)) throw new ZipImportError('encrypted', '压缩包已加密，请解密后重新上传');
      report.push({ name: c.name, status: 'skipped', reason: 'extract-failed' });
      continue;
    }
    let text: string;
    try {
      text = decoder.decode(buf);
    } catch {
      report.push({ name: c.name, status: 'skipped', reason: 'encoding-unsupported' });
      continue;
    }
    const parsed = parseZipFile(text);
    if (!parsed) {
      report.push({ name: c.name, status: 'skipped', reason: 'format-mismatch' });
      continue;
    }
    const usable = parsed.entries.filter((e) => e.source.trim().length > 0);
    if (usable.length === 0) {
      report.push({ name: c.name, status: 'skipped', reason: 'no-entries' });
      continue;
    }
    const record: ZipFileRecord = {
      name: c.name,
      kind: parsed.kind,
      ...(parsed.separator !== undefined ? { separator: parsed.separator } : {}),
      entryStart: totalEntries,
      entryCount: usable.length,
    };
    files.push({
      record,
      entries: usable,
      ...(parsed.template ? { template: parsed.template } : {}),
      ...(parsed.skeleton !== undefined ? { skeleton: parsed.skeleton } : {}),
    });
    report.push({ name: c.name, status: 'imported', entries: usable.length });
    totalEntries += usable.length;
  }
  return { files, report, totalEntries };
}

/** 校验未知载荷是否为合法 ZipManifest。 */
export function isZipManifest(value: unknown): value is ZipManifest {
  if (typeof value !== 'object' || value === null) return false;
  const m = value as { format?: unknown; files?: unknown };
  if (m.format !== 'zip' || !Array.isArray(m.files)) return false;
  return (m.files as unknown[]).every((f) => {
    if (typeof f !== 'object' || f === null) return false;
    const r = f as Record<string, unknown>;
    return typeof r.name === 'string' && typeof r.kind === 'string'
      && typeof r.entryStart === 'number' && typeof r.entryCount === 'number';
  });
}

/**
 * 按清单逐文件渲染：targets 为全局 idx -> 译文（调用方已按 译文>原文 解析）。
 * readData(record) 返回该文件模板（txt）或骨架（json）。
 */
export function renderZipFiles(
  manifest: ZipManifest,
  readData: (record: ZipFileRecord) => unknown,
  targets: ReadonlyMap<number, string>,
): Array<{ name: string; data: Buffer }> {
  return manifest.files.map((rec) => {
    const data = readData(rec);
    if (rec.kind === 'json-array') {
      const arr = JSON.parse(JSON.stringify(Array.isArray(data) ? data : [])) as Array<Record<string, unknown>>;
      arr.forEach((el, localIdx) => {
        const t = targets.get(rec.entryStart + localIdx);
        if (t !== undefined) el.target = t;
        else if (el.target === undefined) el.target = el.source;
      });
      return { name: rec.name, data: Buffer.from(`${JSON.stringify(arr, null, 2)}\n`, 'utf-8') };
    }
    if (rec.kind === 'json-map') {
      const src = (typeof data === 'object' && data !== null ? data : {}) as Record<string, string>;
      const out: Record<string, string> = {};
      Object.keys(src).forEach((key, localIdx) => {
        out[key] = targets.get(rec.entryStart + localIdx) ?? src[key] ?? key;
      });
      return { name: rec.name, data: Buffer.from(`${JSON.stringify(out, null, 2)}\n`, 'utf-8') };
    }
    if (!isTxtTemplate(data)) throw new Error(`txt 模板无效：${rec.name}`);
    const localTargets = new Map<number, string>();
    for (let i = 0; i < rec.entryCount; i++) {
      const t = targets.get(rec.entryStart + i);
      if (t !== undefined) localTargets.set(i, t);
    }
    return { name: rec.name, data: Buffer.from(renderTxt(data, localTargets), 'utf-8') };
  });
}

/** 将渲染结果打包为 zip 缓冲区（一层文件名）。 */
export function buildZipBuffer(files: Array<{ name: string; data: Buffer }>): Buffer {
  const zip = new AdmZip();
  for (const f of files) zip.addFile(f.name, f.data);
  return zip.toBuffer();
}
