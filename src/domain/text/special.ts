/**
 * 文本预处理领域：文本规范化与成人内容判定。
 */

/** 特殊文本处理结果。 */
export interface SpecialTextResult { normalized: string; isAdult: boolean; skipped: boolean; reason?: string; }

// 控制字符与零宽字符的匹配正则
const CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F]/g;
const ZERO_WIDTH = /[\u200B-\u200D\uFEFF]/g;

/**
 * 规范化文本：NFC 归一化、移除零宽/控制字符、首尾空白裁剪。
 * @param text 原始文本。
 * @returns 规范化后的文本。
 */
export function normalizeText(text: string): string {
  let t = text.normalize('NFC');
  t = t.replace(ZERO_WIDTH, '');
  t = t.replace(CONTROL_CHARS, '');
  return t.trim();
}

/**
 * 判断文本是否包含成人关键词（大小写不敏感）。
 * @param text 待判定文本。
 * @param keywords 成人关键词列表。
 * @returns 是否命中成人内容。
 */
export function classifyAdult(text: string, keywords: string[]): boolean {
  const lower = text.toLowerCase();
  return keywords.some(k => k.length > 0 && lower.includes(k.toLowerCase()));
}

/**
 * 处理特殊文本：规范化并判定是否为空/成人内容。
 * @param text 原始文本。
 * @param adultKeywords 成人关键词列表。
 * @returns 处理结果，空文本会被跳过。
 */
// 代码片段识别：包含典型代码特征时跳过翻译
const CODE_PATTERNS = [/```/, /\b(function|const|let|var|import|export|class|interface|return)\b/, /[{};]/, /=>/];

export function isCodeSnippet(text: string): boolean {
  return CODE_PATTERNS.some(p => p.test(text));
}

/**
 * 全角数字/标点归一化为半角（０-９ ． ， ％ －），仅供纯数字判定使用，不改变原文。
 */
export function normalizeNumericWidth(text: string): string {
  return text
    .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/．/g, '.')
    .replace(/，/g, ',')
    .replace(/％/g, '%')
    .replace(/－/g, '-');
}

/**
 * 纯数字/编号的判定模式（整串匹配，忽略首尾空白与全角/半角差异）。
 *
 * 纳入（无需翻译，导入时标记 no-translation）：
 *  - 纯整数：42、00123、+7、-3
 *  - 小数：3.14、.5、5.
 *  - 千分位：1,234、1,234,567.89、-1,234.5
 *  - 百分比：50%、12.5%、12.5 %、-1,234.5%
 *  - 纯数字编号串：1-2-3、001-02、1.2.3、1_000、1/2
 *  - 全数字日期：2024-01-15、12/31/2024（目标即原文，日期数字本身无需翻译）
 *
 * 不纳入（保持既有翻译路径）：
 *  - 任何含字母者：A1、ABC-123、1e5（科学计数法）、v1.2.3、No.5、第3章
 *  - 货币符号前缀：¥100、$5（金额表述可能需本地化）
 *  - 文字日期：2024年1月1日、Jan 1, 2024（含文字，需翻译/本地化）
 *  - 不规范千分位（12,34）、空格千分位（1 000）、尾随分隔符（1-）等畸形串
 */
const NO_TRANSLATION_RE = /^(?:[+-]?(?:\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d*)?|\.\d+)\s*%?|\d+(?:[-/]\d+)+|\d+(?:\.\d+){2,}|\d+(?:_\d+)+)$/;

/**
 * 判断文本是否为纯数字/编号（无需翻译）。
 * @param text 待判定文本。
 * @returns 是否命中纯数字/编号模式。
 */
export function isNoTranslationText(text: string): boolean {
  const t = normalizeNumericWidth(text).trim();
  if (t.length === 0) return false;
  return NO_TRANSLATION_RE.test(t);
}

export function processSpecialText(text: string, adultKeywords: string[]): SpecialTextResult {
  const normalized = normalizeText(text);
  if (normalized.length === 0) return { normalized, isAdult: false, skipped: true, reason: 'empty' };
  if (isCodeSnippet(normalized)) return { normalized, isAdult: false, skipped: true, reason: 'code' };
  if (isNoTranslationText(normalized)) return { normalized, isAdult: false, skipped: true, reason: 'no-translation' };
  const isAdult = classifyAdult(normalized, adultKeywords);
  return { normalized, isAdult, skipped: false };
}
