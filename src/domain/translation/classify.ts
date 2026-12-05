import type { EntryKind } from './entry.js';

export function classifyEntry(text: string): EntryKind {
  const t = text.trim();
  if (t.length === 0) return 'abnormal';
  if (/^\d+(\.\d+)?%?$/.test(t)) return 'number';
  if (/[{};]/.test(t) && /var|function|const|let/.test(t)) return 'code';
  if (/[{}%]/.test(t) || /%s|%d|\\n/.test(t)) return 'placeholder';
  if (t.length < 30) return 'short';
  if (t.length > 2000) return 'long';
  return 'normal';
}
