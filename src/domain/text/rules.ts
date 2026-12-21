/**
 * 翻译规则注册表：条目文本的分流规则集中定义，按序判定。
 *
 * 规则分两类：
 *  - generic（通用增强）：对所有导入格式生效——纯数字、纯代码、大驼峰指令直接跳过翻译；
 *  - rvpacker（格式专属）：仅当上下文 format 为 'txt'（或旧值 'rvpacker-txt'）时参与——IN-GAME 词条打标。
 *
 * disposition：
 *  - skip：命中即不入翻译队列，导入时落 ledger.state='no_translation'，state_reason 取 skipReason；
 *  - tag：仅打标记录（tags），不改变分流。
 *
 * 单项谓词实现见 special.ts，本文件只做组合与顺序（顺序即优先级：numeric > code > dollar-ref > id > command）。
 */
import { isCallExpressionCodeText, isCamelCaseCommand, isCodeCommentText, isCodeExpressionText, isColonNumberCodeText, isCommandSequenceText, isControlSequenceLineText, isCssDeclarationText, isFilenameText, isHexColorText, isIdTokenText, isNoTranslationText, isNotetagLineText, isPascalCaseCommand, isPluginDiagnosticText, isPluginRequirementText, isPureCodeText, isPureSymbolText, isQuoteFragmentText, isResourcePathText, isShaderCodeText, isVariableRefText } from './special.js';

/** 规则作用域：generic 通用 / rvpacker 格式专属。 */
export type RuleScope = 'generic' | 'rvpacker';

/** 跳过翻译的原因（同时用作 ledger.state_reason）。 */
export type SkipReason = 'numeric' | 'code' | 'command' | 'id';

/** 条目文本判定上下文。 */
export interface EntryTextContext {
  /** 导入格式（如 'rvpacker-txt'）；未提供视为通用格式。 */
  format?: string | undefined;
  /** 是否为 rvpacker 的 IN-GAME 词条（解析器前缀标记，贯通后由调用方传入）。 */
  inGame?: boolean | undefined;
  /**
   * 是否过滤代码片段（skipReason='code' 的规则）。缺省 true（保持原行为）。
   * 设为 false 时仅放行 code 类规则；numeric / id / command 规则仍照常跳过。
   */
  filterCode?: boolean | undefined;
}

/** 单条翻译规则。 */
export interface TextRule {
  id: string;
  scope: RuleScope;
  disposition: 'skip' | 'tag';
  skipReason?: SkipReason;
  matches: (text: string, ctx: EntryTextContext) => boolean;
}

/** 规则注册表（按序即优先级；skip 规则命中第一条生效）。 */
export const TEXT_RULES: readonly TextRule[] = [
  { id: 'numeric', scope: 'generic', disposition: 'skip', skipReason: 'numeric', matches: (t) => isNoTranslationText(t) },
  { id: 'hex-color', scope: 'generic', disposition: 'skip', skipReason: 'numeric', matches: (t) => isHexColorText(t) },
  { id: 'pure-code', scope: 'generic', disposition: 'skip', skipReason: 'code', matches: (t) => isPureCodeText(t) },
  { id: 'pure-symbol', scope: 'generic', disposition: 'skip', skipReason: 'code', matches: (t) => isPureSymbolText(t) },
  { id: 'call-expression', scope: 'generic', disposition: 'skip', skipReason: 'code', matches: (t) => isCallExpressionCodeText(t) },
  { id: 'control-sequence', scope: 'generic', disposition: 'skip', skipReason: 'code', matches: (t) => isControlSequenceLineText(t) },
  { id: 'dollar-ref', scope: 'generic', disposition: 'skip', skipReason: 'code', matches: (t) => isVariableRefText(t) },
  { id: 'colon-number', scope: 'generic', disposition: 'skip', skipReason: 'code', matches: (t) => isColonNumberCodeText(t) },
  { id: 'quote-fragment', scope: 'generic', disposition: 'skip', skipReason: 'code', matches: (t) => isQuoteFragmentText(t) },
  { id: 'id-token', scope: 'generic', disposition: 'skip', skipReason: 'id', matches: (t) => isIdTokenText(t) },
  { id: 'resource-path', scope: 'generic', disposition: 'skip', skipReason: 'id', matches: (t) => isResourcePathText(t) },
  { id: 'filename', scope: 'generic', disposition: 'skip', skipReason: 'id', matches: (t) => isFilenameText(t) },
  { id: 'code-comment', scope: 'generic', disposition: 'skip', skipReason: 'code', matches: (t) => isCodeCommentText(t) },
  { id: 'code-expression', scope: 'generic', disposition: 'skip', skipReason: 'code', matches: (t) => isCodeExpressionText(t) },
  { id: 'plugin-requirement', scope: 'generic', disposition: 'skip', skipReason: 'code', matches: (t) => isPluginRequirementText(t) },
  { id: 'shader-code', scope: 'generic', disposition: 'skip', skipReason: 'code', matches: (t) => isShaderCodeText(t) },
  { id: 'plugin-diagnostic', scope: 'generic', disposition: 'skip', skipReason: 'code', matches: (t) => isPluginDiagnosticText(t) },
  { id: 'css-declaration', scope: 'generic', disposition: 'skip', skipReason: 'code', matches: (t) => isCssDeclarationText(t) },
  { id: 'pascal-command', scope: 'generic', disposition: 'skip', skipReason: 'command', matches: (t) => isPascalCaseCommand(t) },
  { id: 'camel-command', scope: 'generic', disposition: 'skip', skipReason: 'command', matches: (t) => isCamelCaseCommand(t) },
  { id: 'command-sequence', scope: 'generic', disposition: 'skip', skipReason: 'command', matches: (t) => isCommandSequenceText(t) },
  { id: 'notetag-line', scope: 'generic', disposition: 'skip', skipReason: 'command', matches: (t) => isNotetagLineText(t) },
  { id: 'in-game-name', scope: 'rvpacker', disposition: 'tag', matches: (_t, ctx) => ctx.inGame === true },
];

/** 条目文本分类结果。 */
export interface ClassifiedText {
  /** 命中的跳过原因；null 表示需翻译。 */
  skipReason: SkipReason | null;
  /** 命中的打标规则 id 列表。 */
  tags: string[];
}

const ruleApplies = (rule: TextRule, ctx: EntryTextContext): boolean =>
  rule.scope === 'generic' || ctx.format === 'txt' || ctx.format === 'rvpacker-txt';

/**
 * 对条目文本运行规则注册表。
 * @param text 条目原文。
 * @param ctx 条目上下文（格式、IN-GAME 标记）。
 * @returns 跳过原因（首个命中的 skip 规则）与全部命中标签。
 */
export function classifyEntryText(text: string, ctx: EntryTextContext = {}): ClassifiedText {
  const tags: string[] = [];
  let skipReason: SkipReason | null = null;
  for (const rule of TEXT_RULES) {
    if (!ruleApplies(rule, ctx)) continue;
    if (!rule.matches(text, ctx)) continue;
    if (rule.disposition === 'tag') tags.push(rule.id);
    // 关闭代码片段过滤：命中的 code 类跳过规则不生效，继续尝试其余规则（numeric/id/command 仍会跳过）。
    else if (rule.skipReason === 'code' && ctx.filterCode === false) continue;
    else if (skipReason === null && rule.skipReason) skipReason = rule.skipReason;
  }
  return { skipReason, tags };
}

/**
 * 判断文本是否可跳过翻译（任一 skip 规则命中）。
 * @param text 条目原文。
 * @param ctx 条目上下文。
 */
export function isSkippableText(text: string, ctx: EntryTextContext = {}): boolean {
  return classifyEntryText(text, ctx).skipReason !== null;
}
