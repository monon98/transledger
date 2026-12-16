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
import { logSwallowed } from '../../infrastructure/logging/logger.js';

type ZipEntry = ReturnType<AdmZip['getEntries']>[number];

export const ZIP_LIMITS = {
  maxArchiveBytes: 100 * 1024 * 1024,
  maxFiles: 200,
  maxFileBytes: 50 * 1024 * 1024,
  maxTotalBytes: 500 * 1024 * 1024,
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
  skippedFiles?: ZipSkippedFileRecord[];
}

export interface ZipSkippedFileRecord {
  name: string;
  reason?: string;
  dataFile?: string;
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
  kind?: ZipFileKind;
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
  skipped: ZipSkippedFile[];
}

export interface ZipSkippedFile {
  name: string;
  reason: string;
  data: Buffer;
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

/**
 * 自动判定单个文件格式：已给文件名时先过扩展名门禁（仅 .txt/.json 参与，.md 等直接返回 null），
 * 再按内容判定（JSON 形状优先，其次按 txt 分隔符嗅探）；不给文件名时保持旧的内容嗅探行为。
 */
export function detectZipFileKind(text: string, fileName?: string): { kind: ZipFileKind; separator?: string } | null {
  const lowerName = typeof fileName === 'string' ? fileName.toLowerCase() : undefined;
  const isJsonName = lowerName !== undefined && lowerName.endsWith('.json');
  const isTxtName = lowerName !== undefined && lowerName.endsWith('.txt');
  if (fileName !== undefined && !isJsonName && !isTxtName) return null;
  const trimmed = String(text ?? '').trim();
  if (!isTxtName && (trimmed.startsWith('[') || trimmed.startsWith('{'))) {
    try {
      const value: unknown = JSON.parse(trimmed);
      if (Array.isArray(value)) {
        const ok = value.length > 0 && value.every((el) => typeof el === 'string'
          || (typeof el === 'object' && el !== null
          && typeof (el as { source?: unknown }).source === 'string'
          && ((el as { target?: unknown }).target === undefined || typeof (el as { target?: unknown }).target === 'string')));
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
  if (isJsonName) return null;
  for (const { kind, separator } of TEXT_SEPARATORS) {
    if (sniffTxt(text, separator)) return { kind, separator };
  }
  return null;
}

/** 解析单个已判定文件：txt 走现有 parseTxt；JSON 按形状提取词条，骨架保留源文件原文（导出按模板回填、不重排版）。 */
export function parseZipFile(text: string, fileName?: string): { kind: ZipFileKind; separator?: string; entries: ZipEntryInput[]; template?: TxtTemplate; skeleton?: unknown } | null {
  const detected = detectZipFileKind(text, fileName);
  if (!detected) return null;
  const bodyText = String(text ?? '').replace(/^\uFEFF/, '');
  if (detected.kind === 'json-array') {
    const arr = JSON.parse(bodyText.trim()) as Array<string | Record<string, unknown>>;
    const entries: ZipEntryInput[] = arr.map((el) => {
      if (typeof el === 'string') return { source: el } as ZipEntryInput;
      const entry: ZipEntryInput = { source: String(el.source ?? '') };
      if (typeof el.target === 'string') entry.target = el.target;
      return entry;
    });
    return { kind: detected.kind, entries, skeleton: bodyText };
  }
  if (detected.kind === 'json-map') {
    const obj = JSON.parse(bodyText.trim()) as Record<string, string>;
    const entries: ZipEntryInput[] = Object.entries(obj).map(([source, target]) => ({ source, target }));
    return { kind: detected.kind, entries, skeleton: bodyText };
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
  // 扫描层级：全部文件同属一个公共顶层目录时，目录内直属文件参与扫描（scanName），
  // 但记录/报告/导出一律保留原路径（含公共顶层，如 pack/a.txt）；更深层文件只作跳过文件原样还原。
  let stripPrefix = '';
  if (metas.length > 0 && metas.every((m) => m.name.includes('/'))) {
    const first = metas[0]?.name.split('/')[0] ?? '';
    if (first && metas.every((m) => m.name.split('/')[0] === first)) stripPrefix = `${first}/`;
  }
  const candidates = metas
    .map((m) => ({
      entry: m.entry,
      name: m.name,
      scanName: stripPrefix && m.name.startsWith(stripPrefix) ? m.name.slice(stripPrefix.length) : m.name,
    }))
    .filter((m) => m.name.length > 0 && m.scanName.length > 0 && !m.name.endsWith('/'));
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
  const skipped: ZipSkippedFile[] = [];
  let totalEntries = 0;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const readEntryData = (entry: ZipEntry): Buffer | null => {
    try {
      return entry.getData();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/encrypt/i.test(msg)) throw new ZipImportError('encrypted', '压缩包已加密，请解密后重新上传');
      return null;
    }
  };
  const pushSkipped = (name: string, reason: string, data: Buffer | null): void => {
    report.push({ name, status: 'skipped', reason });
    if (data) skipped.push({ name, reason, data });
  };
  for (const c of candidates) {
    if (c.scanName.includes('/')) {
      pushSkipped(c.name, 'nested-path', readEntryData(c.entry));
      continue;
    }
    const lowerScanName = c.scanName.toLowerCase();
    if (!lowerScanName.endsWith('.txt') && !lowerScanName.endsWith('.json')) {
      pushSkipped(c.name, 'unsupported-extension', readEntryData(c.entry));
      continue;
    }
    if (entrySize(c.entry) > ZIP_LIMITS.maxFileBytes) {
      pushSkipped(c.name, 'file-too-large', readEntryData(c.entry));
      continue;
    }
    const buf = readEntryData(c.entry);
    if (!buf) {
      report.push({ name: c.name, status: 'skipped', reason: 'extract-failed' });
      continue;
    }
    let text: string;
    try {
      text = decoder.decode(buf);
    } catch {
      pushSkipped(c.name, 'encoding-unsupported', buf);
      continue;
    }
    const parsed = parseZipFile(text, c.scanName);
    if (!parsed) {
      pushSkipped(c.name, 'format-mismatch', buf);
      continue;
    }
    const usable = parsed.entries.filter((e) => e.source.trim().length > 0).map((e) => ({ ...e, kind: parsed.kind }));
    if (usable.length === 0) {
      pushSkipped(c.name, 'no-entries', buf);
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
  return { files, report, totalEntries, skipped };
}

/** 校验未知载荷是否为合法 ZipManifest。 */
export function isZipManifest(value: unknown): value is ZipManifest {
  if (typeof value !== 'object' || value === null) return false;
  const m = value as { format?: unknown; files?: unknown; skippedFiles?: unknown };
  if (m.format !== 'zip' || !Array.isArray(m.files)) return false;
  const filesOk = (m.files as unknown[]).every((f) => {
    if (typeof f !== 'object' || f === null) return false;
    const r = f as Record<string, unknown>;
    return typeof r.name === 'string' && typeof r.kind === 'string'
      && typeof r.entryStart === 'number' && typeof r.entryCount === 'number';
  });
  if (!filesOk) return false;
  if (m.skippedFiles === undefined) return true;
  if (!Array.isArray(m.skippedFiles)) return false;
  return (m.skippedFiles as unknown[]).every((f) => {
    if (typeof f !== 'object' || f === null) return false;
    const r = f as Record<string, unknown>;
    return typeof r.name === 'string'
      && (r.reason === undefined || typeof r.reason === 'string')
      && (r.dataFile === undefined || typeof r.dataFile === 'string');
  });
}

interface JsonTextEdit { start: number; end: number; text: string; }
interface JsonObjectProp { key: string; valueStart: number; valueEnd: number; valueKind: string; }

function skipJsonWs(text: string, i: number): number {
  let p = i;
  while (p < text.length) {
    const ch = text.charAt(p);
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') p++;
    else break;
  }
  return p;
}

function scanJsonStringEnd(text: string, start: number): number {
  let p = start + 1;
  while (p < text.length) {
    const ch = text.charAt(p);
    if (ch === '\\') { p += 2; continue; }
    if (ch === '"') return p + 1;
    p++;
  }
  return text.length;
}

function findJsonMatchingClose(text: string, start: number): number {
  const open = text.charAt(start);
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  let p = start;
  while (p < text.length) {
    const ch = text.charAt(p);
    if (ch === '"') { p = scanJsonStringEnd(text, p); continue; }
    if (ch === open) depth++;
    else if (ch === close) { depth--; if (depth === 0) return p; }
    p++;
  }
  return text.length - 1;
}

function scanJsonValueEnd(text: string, start: number): number {
  const s = skipJsonWs(text, start);
  const ch = text.charAt(s);
  if (ch === '"') return scanJsonStringEnd(text, s);
  if (ch === '{' || ch === '[') return findJsonMatchingClose(text, s) + 1;
  let p = s;
  while (p < text.length) {
    const c = text.charAt(p);
    if (c === ',' || c === '}' || c === ']') break;
    p++;
  }
  return p;
}

function parseJsonObjectProps(text: string, objStart: number): { props: JsonObjectProp[]; end: number } {
  const end = findJsonMatchingClose(text, objStart);
  const props: JsonObjectProp[] = [];
  let p = skipJsonWs(text, objStart + 1);
  if (text.charAt(p) === '}') return { props, end };
  while (p < end) {
    if (text.charAt(p) !== '"') break;
    const keyStart = p;
    const keyEnd = scanJsonStringEnd(text, p);
    let key = text.slice(keyStart, keyEnd);
    try { const parsed: unknown = JSON.parse(key); if (typeof parsed === 'string') key = parsed; } catch (e) { logSwallowed('zip.ts', e); }
    p = skipJsonWs(text, keyEnd);
    if (text.charAt(p) === ':') p++;
    p = skipJsonWs(text, p);
    const valueStart = p;
    const valueEnd = scanJsonValueEnd(text, p);
    props.push({ key, valueStart, valueEnd, valueKind: text.charAt(valueStart) });
    p = skipJsonWs(text, valueEnd);
    if (text.charAt(p) === ',') { p = skipJsonWs(text, p + 1); continue; }
    break;
  }
  return { props, end };
}

function lastJsonProp(props: JsonObjectProp[], key: string): JsonObjectProp | undefined {
  for (let i = props.length - 1; i >= 0; i--) { const pr = props[i]; if (pr && pr.key === key) return pr; }
  return undefined;
}

function jsonStringPropValue(text: string, prop: JsonObjectProp | undefined): string | undefined {
  if (!prop || prop.valueKind !== '"') return undefined;
  try { const v: unknown = JSON.parse(text.slice(prop.valueStart, prop.valueEnd)); return typeof v === 'string' ? v : undefined; } catch { return undefined; }
}

function applyJsonEdits(text: string, edits: JsonTextEdit[]): string {
  if (edits.length === 0) return text;
  // 单遍拼接：按 start 升序一次切段 join，复杂度 O(文本长度 + 编辑数)。
  // 旧实现逐编辑整串重拼为 O(编辑数 × 文本长度)，大骨架（数万条）会阻塞分钟级（2026-12-15 删除大任务实测）。
  const sorted = [...edits].sort((a, b) => a.start - b.start);
  const parts: string[] = [];
  let cursor = 0;
  for (const e of sorted) {
    if (e.start < cursor) continue; // 重叠编辑跳过后序（解析器不产生重叠，此为防御）
    if (e.start > cursor) parts.push(text.slice(cursor, e.start));
    parts.push(e.text);
    cursor = e.end;
  }
  parts.push(text.slice(cursor));
  return parts.join('');
}

function jsonTextStart(text: string): number {
  let p = 0;
  if (text.charCodeAt(0) === 0xFEFF) p = 1;
  return skipJsonWs(text, p);
}

/** JSON 数组源模板回填：只替换 target 字符串字面量（缺 target 时插入），其余原文（格式/键序/转义）不动。 */
function renderJsonArrayTemplate(text: string, entryStart: number, targets: ReadonlyMap<number, string>): string {
  const start = jsonTextStart(text);
  if (text.charAt(start) !== '[') return text;
  const arrEnd = findJsonMatchingClose(text, start);
  const edits: JsonTextEdit[] = [];
  let localIdx = -1;
  let p = skipJsonWs(text, start + 1);
  while (p < arrEnd) {
    if (text.charAt(p) !== '{') {
      const valEnd = scanJsonValueEnd(text, p);
      if (text.charAt(p) === '"') {
        let sv: unknown;
        try { sv = JSON.parse(text.slice(p, valEnd)); } catch { sv = undefined; }
        if (typeof sv === 'string' && sv.trim().length > 0) {
          localIdx++;
          const t = targets.get(entryStart + localIdx);
          if (t !== undefined) edits.push({ start: p, end: valEnd, text: JSON.stringify(t) });
        }
      }
      p = skipJsonWs(text, valEnd);
    } else {
      const { props, end: objEnd } = parseJsonObjectProps(text, p);
      const sourceVal = jsonStringPropValue(text, lastJsonProp(props, 'source'));
      const usable = typeof sourceVal === 'string' && sourceVal.trim().length > 0;
      if (usable) localIdx++;
      if (usable) {
        const t = targets.get(entryStart + localIdx);
        const targetProp = lastJsonProp(props, 'target');
        if (targetProp && targetProp.valueKind === '"' && t !== undefined) {
          edits.push({ start: targetProp.valueStart, end: targetProp.valueEnd, text: JSON.stringify(t) });
        } else if (!targetProp) {
          const inner = text.slice(p + 1, objEnd).trim();
          const prefix = inner.length > 0 ? ',' : '';
          edits.push({ start: objEnd, end: objEnd, text: `${prefix}"target": ${JSON.stringify(t ?? sourceVal ?? '')}` });
        }
      }
      p = skipJsonWs(text, objEnd + 1);
    }
    if (text.charAt(p) === ',') p = skipJsonWs(text, p + 1);
  }
  return applyJsonEdits(text, edits);
}

/** JSON 映射源模板回填：只替换可用键的字符串值，格式与键序原样保留；重复键以最后一次出现为准（与 JSON.parse 折叠一致）。 */
function renderJsonMapTemplate(text: string, entryStart: number, targets: ReadonlyMap<number, string>): string {
  const start = jsonTextStart(text);
  if (text.charAt(start) !== '{') return text;
  const { props } = parseJsonObjectProps(text, start);
  const lastIndexByKey = new Map<string, number>();
  props.forEach((pr, i) => { if (pr.key.trim().length > 0) lastIndexByKey.set(pr.key, i); });
  const localIndexByKey = new Map<string, number>();
  for (const pr of props) {
    if (pr.key.trim().length > 0 && !localIndexByKey.has(pr.key)) localIndexByKey.set(pr.key, localIndexByKey.size);
  }
  const edits: JsonTextEdit[] = [];
  props.forEach((pr, i) => {
    if (pr.key.trim().length === 0 || lastIndexByKey.get(pr.key) !== i || pr.valueKind !== '"') return;
    const li = localIndexByKey.get(pr.key);
    if (li === undefined) return;
    const t = targets.get(entryStart + li);
    if (t !== undefined) edits.push({ start: pr.valueStart, end: pr.valueEnd, text: JSON.stringify(t) });
  });
  return applyJsonEdits(text, edits);
}

/** 单文件 JSON 骨架回填（普通 JSON 导入保形导出与 ZIP 共用同一模板渲染）。 */
export function renderJsonSkeletonText(kind: 'json-array' | 'json-map', skeleton: string, targets: ReadonlyMap<number, string>): string {
  return kind === 'json-array' ? renderJsonArrayTemplate(skeleton, 0, targets) : renderJsonMapTemplate(skeleton, 0, targets);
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
      // 新清单骨架为源文件原文：按模板原地回填，格式/键序不变；非字符串（旧清单解析骨架）走下方旧逻辑。
      if (typeof data === 'string') {
        return { name: rec.name, data: Buffer.from(renderJsonArrayTemplate(data, rec.entryStart, targets), 'utf-8') };
      }
      const arr = JSON.parse(JSON.stringify(Array.isArray(data) ? data : [])) as Array<Record<string, unknown>>;
      // 与导入端过滤一致：空/空白 source 的元素不占全局 idx，渲染计数只数可用条目，
      // 避免空条目之后所有译文整体错位（其 target 原样保留）。
      let localIdx = -1;
      arr.forEach((el) => {
        const usable = typeof el.source === 'string' && el.source.trim().length > 0;
        if (usable) localIdx += 1;
        const t = usable ? targets.get(rec.entryStart + localIdx) : undefined;
        if (t !== undefined) el.target = t;
        else if (usable && el.target === undefined) el.target = el.source;
      });
      return { name: rec.name, data: Buffer.from(`${JSON.stringify(arr, null, 2)}\n`, 'utf-8') };
    }
    if (rec.kind === 'json-map') {
      if (typeof data === 'string') {
        return { name: rec.name, data: Buffer.from(renderJsonMapTemplate(data, rec.entryStart, targets), 'utf-8') };
      }
      const src = (typeof data === 'object' && data !== null ? data : {}) as Record<string, string>;
      const out: Record<string, string> = {};
      // 与导入端过滤一致：空键不占全局 idx（导入端 source=key 同样按 trim 非空过滤）。
      let localIdx = -1;
      Object.keys(src).forEach((key) => {
        if (key.trim().length > 0) localIdx += 1;
        out[key] = (localIdx >= 0 && key.trim().length > 0 ? targets.get(rec.entryStart + localIdx) : undefined) ?? src[key] ?? key;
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
