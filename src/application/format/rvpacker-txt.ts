/**
 * 应用层：rvpacker-txt 格式解析/渲染。
 *
 * 行格式：原文<#>译文（默认分隔符 `<#>`，可通过 `separator` 配置）。
 * - 以 `<!>` 开头的注释行原样保留、永不翻译；例外是可翻译模式
 *   `<!>IN-GAME DISPLAYED NAME: <原文><#>译文`，按普通词条导入，
 *   导出时保留该前缀。
 * - 普通行：首个分隔符前为原文，其后各段为待选译文槽位；最后一个
 *   非空槽位视为既有译文（导入时写入条目 target，与其他格式一致）。
 * - `\#` 转义标记在原文/译文中按字面保留，存储层不转成真实换行；
 *   渲染时若译文含真实换行，写回为 `\#`，保证一行一条目。
 * - 无分隔符行（回退）：整行为原文、译文为空。
 * - 多槽位导出：只回填最后一格，前面槽位（含空槽）原样保留。
 *
 * 现有 .txt 兼容性：前端旧逻辑支持 `|||` / Tab 分隔的纯文本，
 * 因此检测（sniff）必须见到 `<#>`（或 IN-GAME 模式）才走本格式，
 * 否则回退旧解析，避免冲突。
 */

/** rvpacker-txt 默认原文/译文分隔符。 */
export const RVPACKER_DEFAULT_SEPARATOR = '<#>';

/** 可翻译注释行的固定前缀（`<!>` 注释 + 游戏内显示名称）。 */
export const RVPACKER_IN_GAME_PREFIX = '<!>IN-GAME DISPLAYED NAME: ';

/** 注释/空行/无原文的退化行：原样保留。 */
export interface RvpackerRawLine { kind: 'raw'; raw: string; }

/** 词条行：prefix 为 IN-GAME 前缀（普通行为空），segments[0] 为原文段，其余为译文槽位。 */
export interface RvpackerEntryLine { kind: 'entry'; idx: number; prefix: string; segments: string[]; hasSeparator: boolean; }

export type RvpackerLine = RvpackerRawLine | RvpackerEntryLine;

/** 一次导入的完整模板：导出时按模板逐行回填译文，未触碰的行字节稳定。 */
export interface RvpackerTemplate {
  format: 'rvpacker-txt';
  separator: string;
  eol: string;
  lines: RvpackerLine[];
}

/** 解析出的标准导入条目（与前端导入载荷的 entries 同形）。 */
export interface RvpackerEntry { idx: number; source: string; target?: string; }

export interface RvpackerParsed { entries: RvpackerEntry[]; template: RvpackerTemplate; }

const resolveSeparator = (separator?: string): string =>
  typeof separator === 'string' && separator.length > 0 ? separator : RVPACKER_DEFAULT_SEPARATOR;

/**
 * 嗅探文本是否为 rvpacker-txt（含分隔符，或 IN-GAME 可翻译模式）。
 * @param text 待检测文本。
 * @param separator 分隔符（默认 `<#>`）。
 * @returns 命中任一行即为 true。
 */
export function sniffRvpackerTxt(text: string, separator: string = RVPACKER_DEFAULT_SEPARATOR): boolean {
  const sep = resolveSeparator(separator);
  for (const line of String(text ?? '').split(/\r\n|\n|\r/)) {
    if (line.startsWith(RVPACKER_IN_GAME_PREFIX)) return true;
    if (line.startsWith('<!>')) continue;
    if (line.includes(sep)) return true;
  }
  return false;
}

/**
 * 解析 rvpacker-txt 文本为导入条目 + 导出模板。
 * 段内容不做 trim（字节稳定性由模板保证）；仅空槽判定用 trim。
 * @param text 文件文本（可带 BOM）。
 * @param opts.separator 可配置分隔符（默认 `<#>`）。
 * @returns 条目列表与逐行模板。
 */
export function parseRvpackerTxt(text: string, opts?: { separator?: string }): RvpackerParsed {
  const separator = resolveSeparator(opts?.separator);
  const body = String(text ?? '').replace(/^\uFEFF/, '');
  const eol = body.includes('\r\n') ? '\r\n' : '\n';
  const lines: RvpackerLine[] = [];
  const entries: RvpackerEntry[] = [];
  for (const raw of body.split(/\r\n|\n|\r/)) {
    const inGame = raw.startsWith(RVPACKER_IN_GAME_PREFIX);
    if (!inGame && raw.startsWith('<!>')) { lines.push({ kind: 'raw', raw }); continue; }
    if (raw.trim() === '') { lines.push({ kind: 'raw', raw }); continue; }
    const prefix = inGame ? RVPACKER_IN_GAME_PREFIX : '';
    const segments = raw.slice(prefix.length).split(separator);
    const source = segments[0] ?? '';
    if (source.trim() === '') { lines.push({ kind: 'raw', raw }); continue; }
    const idx = entries.length;
    lines.push({ kind: 'entry', idx, prefix, segments, hasSeparator: segments.length > 1 });
    // 最后一个非空译文槽位 = 既有译文
    let target: string | undefined;
    for (let i = segments.length - 1; i >= 1; i--) {
      const slot = segments[i] ?? '';
      if (slot.trim() !== '') { target = slot; break; }
    }
    entries.push(target !== undefined ? { idx, source, target } : { idx, source });
  }
  return { entries, template: { format: 'rvpacker-txt', separator, eol, lines } };
}

/** 渲染前清洗译文：真实换行写回为字面 `\#`，保证一行一条目（`\#` 原样不动）。 */
const sanitizeTargetForLine = (target: string): string => target.replace(/\r\n|\n|\r/g, '\\#');

/**
 * 按模板渲染：注释/空行原样，词条行只回填最后一个译文槽位，
 * 前面槽位（含空槽与已有译文）原样保留；目标未 translated（map 无此 idx）
 * 时保持原行字节不变。无分隔符词条行在译文非空时追加 `<#>译文`。
 * @param template 解析期模板。
 * @param targets idx → 当前译文。
 * @returns 完整文件文本（行尾与模板相同）。
 */
export function renderRvpackerTxt(template: RvpackerTemplate, targets: ReadonlyMap<number, string>): string {
  const separator = resolveSeparator(template.separator);
  const out = template.lines.map((line) => {
    if (line.kind === 'raw') return line.raw;
    const target = targets.get(line.idx);
    if (!line.hasSeparator) {
      const clean = target !== undefined ? sanitizeTargetForLine(target) : '';
      return clean.trim() !== '' ? `${line.prefix}${line.segments[0] ?? ''}${separator}${clean}` : `${line.prefix}${(line.segments[0] ?? '')}`;
    }
    const segments = [...line.segments];
    if (target !== undefined) segments[segments.length - 1] = sanitizeTargetForLine(target);
    return `${line.prefix}${segments.join(separator)}`;
  });
  return out.join(template.eol === '\r\n' ? '\r\n' : '\n');
}

/**
 * 无模板时从条目构建模板（一行一词条：原文<#>译文）。
 * @param entries 条目（按 idx 升序渲染）。
 * @param opts.separator 可配置分隔符。
 * @returns 仅含词条行的模板（eol 用 `\n`）。
 */
export function buildRvpackerTemplateFromEntries(
  entries: { idx: number; source: string; target?: string }[],
  opts?: { separator?: string },
): RvpackerTemplate {
  const separator = resolveSeparator(opts?.separator);
  const lines: RvpackerLine[] = [...entries]
    .sort((a, b) => a.idx - b.idx)
    .map((e) => ({ kind: 'entry' as const, idx: e.idx, prefix: '', segments: [e.source, e.target ?? ''], hasSeparator: true }));
  return { format: 'rvpacker-txt', separator, eol: '\n', lines };
}

/** 无模板快捷渲染：条目 → rvpacker-txt 文本。 */
export function renderRvpackerFromEntries(
  entries: { idx: number; source: string; target?: string }[],
  opts?: { separator?: string },
): string {
  const template = buildRvpackerTemplateFromEntries(entries, opts);
  const targets = new Map(entries.map((e) => [e.idx, e.target ?? ''] as const));
  return renderRvpackerTxt(template, targets);
}

/** 校验未知载荷是否为合法 RvpackerTemplate（导入落盘/导出读回时用）。 */
export function isRvpackerTemplate(value: unknown): value is RvpackerTemplate {
  if (typeof value !== 'object' || value === null) return false;
  const t = value as { format?: unknown; separator?: unknown; eol?: unknown; lines?: unknown };
  if (t.format !== 'rvpacker-txt' || !Array.isArray(t.lines)) return false;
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
