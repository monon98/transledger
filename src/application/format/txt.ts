/**
 * 应用层：txt 格式解析/渲染（三结构：JSON 之外的 txt-<#> 与 txt-|||）。
 *
 * 行格式：原文<分隔符>译文，分隔符为 `<#>`（默认）或 `|||`，两者共用同一套规则：
 * - 以 `<!>` 开头的注释行原样保留、永不翻译；例外是可翻译模式
 *   `<!>IN-GAME DISPLAYED NAME: <原文><#>译文`，按普通词条导入并打标
 *   （条目附 `inGame: true`，供翻译规则注册表判定），导出时保留该前缀。
 * - 词条行资格：必须含分隔符且首段（分隔符前）trim 非空；不满足的行
 *   （无分隔符行、首段为空的行、空行、注释行）不收集为条目，仅由模板
 *   逐行保留，导出时按原始行序原样写回。
 * - 词条行：首段为原文，其后各段为待选译文槽位；导入时最后一个非空
 *   槽位视为既有译文（写入条目 target，与其他格式一致）。
 * - 导出：保留原文首段、丢弃全部原译文槽位，分隔符后只填台账译文
 *   （无译文则空槽）；未匹配行（raw 行）逐字节原样写回。
 * - `\\#` 转义标记在原文/译文中按字面保留，存储层不转成真实换行；
 *   渲染时若译文含真实换行，写回为 `\\#`，保证一行一条目。
 *
 * 持久化模板 `format` 字段新写 `'txt'`；历史落盘的 `'rvpacker-txt'`
 * 仍可读（isTxtTemplate 同时接受两值），按其存储的 separator 分发渲染。
 */

/** txt 默认原文/译文分隔符。 */
export const TXT_DEFAULT_SEPARATOR = '<#>';

/** txt 纯文本三结构分隔符（与 `<#>` 共用词条资格规则）。 */
export const TXT_PIPE_SEPARATOR = '|||';

/** 可翻译注释行的固定前缀（`<!>` 注释 + 游戏内显示名称）。 */
export const TXT_IN_GAME_PREFIX = '<!>IN-GAME DISPLAYED NAME: ';

/** 注释/空行/无分隔符/首段为空的退化行：原样保留、不入条目。 */
export interface TxtRawLine { kind: 'raw'; raw: string; }

/** 词条行：prefix 为 IN-GAME 前缀（普通行为空），segments[0] 为原文段，其余为译文槽位。 */
export interface TxtEntryLine { kind: 'entry'; idx: number; prefix: string; segments: string[]; hasSeparator: boolean; }

export type TxtLine = TxtRawLine | TxtEntryLine;

/** 一次导入的完整模板：导出时按模板逐行回填译文，未匹配行原样保留。 */
export interface TxtTemplate {
  format: 'txt' | 'rvpacker-txt';
  separator: string;
  eol: string;
  lines: TxtLine[];
}

/** 解析出的标准导入条目（与前端导入载荷的 entries 同形）。 */
export interface TxtEntry { idx: number; source: string; target?: string; inGame?: boolean; }

export interface TxtParsed { entries: TxtEntry[]; template: TxtTemplate; }

const resolveSeparator = (separator?: string): string =>
  typeof separator === 'string' && separator.length > 0 ? separator : TXT_DEFAULT_SEPARATOR;

/**
 * 判断一行在本分隔符下是否具备词条资格（非注释、含分隔符、首段 trim 非空；
 * IN-GAME 前缀行为例外，剥离前缀后再按分隔符判定）。
 */
const isEntryLine = (raw: string, sep: string): boolean => {
  const inGame = raw.startsWith(TXT_IN_GAME_PREFIX);
  if (!inGame && raw.startsWith('<!>')) return false;
  if (raw.trim() === '') return false;
  const body = inGame ? raw.slice(TXT_IN_GAME_PREFIX.length) : raw;
  const at = body.indexOf(sep);
  if (at < 0) return false;
  return body.slice(0, at).trim() !== '';
};

/**
 * 检测文本的 txt 结构：任一行在 `<#>` 下具备词条资格（含 IN-GAME 行）
 * 返回 `<#>`；否则任一行在 `|||` 下具备词条资格返回 `|||`；都不命中返回 null。
 */
export function detectTxtSeparator(text: string): string | null {
  const lines = String(text ?? '').split(/\r\n|\n|\r/);
  if (lines.some((line) => isEntryLine(line, TXT_DEFAULT_SEPARATOR))) return TXT_DEFAULT_SEPARATOR;
  if (lines.some((line) => isEntryLine(line, TXT_PIPE_SEPARATOR))) return TXT_PIPE_SEPARATOR;
  return null;
}

/**
 * 嗅探文本是否含指定分隔符的词条行（IN-GAME 行计为命中，仅默认分隔符适用）。
 * @param text 待检测文本。
 * @param separator 分隔符（默认 `<#>`）。
 */
export function sniffTxt(text: string, separator: string = TXT_DEFAULT_SEPARATOR): boolean {
  const sep = resolveSeparator(separator);
  return String(text ?? '').split(/\r\n|\n|\r/).some((line) => isEntryLine(line, sep));
}

/**
 * 解析 txt 文本为导入条目 + 导出模板（`<#>` 与 `|||` 共用资格规则）。
 * 段内容不做 trim（字节稳定性由模板保证）；仅空槽判定用 trim。
 * @param text 文件文本（可带 BOM）。
 * @param opts.separator 可配置分隔符（默认 `<#>`）。
 * @returns 条目列表与逐行模板。
 */
export function parseTxt(text: string, opts?: { separator?: string }): TxtParsed {
  const separator = resolveSeparator(opts?.separator);
  const body = String(text ?? '').replace(/^\uFEFF/, '');
  const eol = body.includes('\r\n') ? '\r\n' : '\n';
  const lines: TxtLine[] = [];
  const entries: TxtEntry[] = [];
  for (const raw of body.split(/\r\n|\n|\r/)) {
    const inGame = raw.startsWith(TXT_IN_GAME_PREFIX);
    if (!isEntryLine(raw, separator)) { lines.push({ kind: 'raw', raw }); continue; }
    const prefix = inGame ? TXT_IN_GAME_PREFIX : '';
    const segments = raw.slice(prefix.length).split(separator);
    const source = segments[0] ?? '';
    const idx = entries.length;
    lines.push({ kind: 'entry', idx, prefix, segments, hasSeparator: true });
    // 最后一个非空译文槽位 = 既有译文
    let target: string | undefined;
    for (let i = segments.length - 1; i >= 1; i--) {
      const slot = segments[i] ?? '';
      if (slot.trim() !== '') { target = slot; break; }
    }
    const entry: TxtEntry = target !== undefined ? { idx, source, target } : { idx, source };
    if (inGame) entry.inGame = true;
    entries.push(entry);
  }
  return { entries, template: { format: 'txt', separator, eol, lines } };
}

/** 渲染前清洗译文：真实换行写回为字面 `\\#`，保证一行一条目（`\\#` 原样不动）。 */
export const sanitizeTargetForLine = (target: string): string => target.replace(/\r\n|\n|\r/g, '\\#');

/**
 * 按模板渲染：未匹配行（raw）逐字原样；词条行保留 IN-GAME 前缀与原文
 * 首段、丢弃全部原译文槽位，分隔符后只填台账译文（targets 无此 idx 时空槽）。
 * @param template 解析期模板（含历史 `rvpacker-txt` 格式落盘模板）。
 * @param targets idx → 当前译文（台账译文优先，调用方按 target>source 解析后传入）。
 * @returns 完整文件文本（行尾与模板相同）。
 */
export function renderTxt(template: TxtTemplate, targets: ReadonlyMap<number, string>): string {
  const separator = resolveSeparator(template.separator);
  const out = template.lines.map((line) => {
    if (line.kind === 'raw') return line.raw;
    const target = targets.get(line.idx);
    const clean = target !== undefined ? sanitizeTargetForLine(target) : '';
    return `${line.prefix}${line.segments[0] ?? ''}${separator}${clean}`;
  });
  return out.join(template.eol === '\r\n' ? '\r\n' : '\n');
}

/**
 * 无模板时从条目构建模板（一行一词条：原文<分隔符>译文）。
 * @param entries 条目（按 idx 升序渲染）。
 * @param opts.separator 可配置分隔符。
 * @returns 仅含词条行的模板（eol 用 `\n`）。
 */
export function buildTxtTemplateFromEntries(
  entries: { idx: number; source: string; target?: string }[],
  opts?: { separator?: string },
): TxtTemplate {
  const separator = resolveSeparator(opts?.separator);
  const lines: TxtLine[] = [...entries]
    .sort((a, b) => a.idx - b.idx)
    .map((e) => ({ kind: 'entry' as const, idx: e.idx, prefix: '', segments: [e.source, e.target ?? ''], hasSeparator: true }));
  return { format: 'txt', separator, eol: '\n', lines };
}

/** 无模板快捷渲染：条目 → txt 文本。 */
export function renderTxtFromEntries(
  entries: { idx: number; source: string; target?: string }[],
  opts?: { separator?: string },
): string {
  const template = buildTxtTemplateFromEntries(entries, opts);
  const targets = new Map(entries.map((e) => [e.idx, e.target ?? ''] as const));
  return renderTxt(template, targets);
}

/** 校验未知载荷是否为合法 TxtTemplate（导入落盘/导出读回时用）；历史 `'rvpacker-txt'` 格式同样可读。 */
export function isTxtTemplate(value: unknown): value is TxtTemplate {
  if (typeof value !== 'object' || value === null) return false;
  const t = value as { format?: unknown; separator?: unknown; eol?: unknown; lines?: unknown };
  if (t.format !== 'txt' && t.format !== 'rvpacker-txt') return false;
  if (!Array.isArray(t.lines)) return false;
  if (typeof t.separator !== 'string' || t.separator.length === 0) return false;
  if (t.eol !== '\r\n' && t.eol !== '\n') return false;
  return t.lines.every((line) => {
    if (typeof line !== 'object' || line === null) return false;
    const l = line as { kind?: unknown; raw?: unknown; idx?: unknown; prefix?: unknown; segments?: unknown; hasSeparator?: unknown };
    if (l.kind === 'raw') return typeof l.raw === 'string';
    if (l.kind === 'entry') {
      return typeof l.idx === 'number' && typeof l.prefix === 'string'
        && Array.isArray(l.segments) && l.segments.every((s) => typeof s === 'string')
        && typeof l.hasSeparator === 'boolean';
    }
    return false;
  });
}
