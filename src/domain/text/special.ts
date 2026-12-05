export interface SpecialTextResult { normalized: string; isAdult: boolean; skipped: boolean; reason?: string; }

const CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F]/g;
const ZERO_WIDTH = /[\u200B-\u200D\uFEFF]/g;

export function normalizeText(text: string): string {
  let t = text.normalize('NFC');
  t = t.replace(ZERO_WIDTH, '');
  t = t.replace(CONTROL_CHARS, '');
  return t.trim();
}

export function classifyAdult(text: string, keywords: string[]): boolean {
  const lower = text.toLowerCase();
  return keywords.some(k => k.length > 0 && lower.includes(k.toLowerCase()));
}

export function processSpecialText(text: string, adultKeywords: string[]): SpecialTextResult {
  const normalized = normalizeText(text);
  if (normalized.length === 0) return { normalized, isAdult: false, skipped: true, reason: 'empty' };
  const isAdult = classifyAdult(normalized, adultKeywords);
  return { normalized, isAdult, skipped: false };
}
