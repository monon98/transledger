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

export function processSpecialText(text: string, adultKeywords: string[]): SpecialTextResult {
  const normalized = normalizeText(text);
  if (normalized.length === 0) return { normalized, isAdult: false, skipped: true, reason: 'empty' };
  if (isCodeSnippet(normalized)) return { normalized, isAdult: false, skipped: true, reason: 'code' };
  const isAdult = classifyAdult(normalized, adultKeywords);
  return { normalized, isAdult, skipped: false };
}
