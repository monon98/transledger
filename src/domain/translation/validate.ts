import type { TranslationResult } from './entry.js';

export function validateResult(r: TranslationResult): { ok: boolean; reason?: string } {
  if (!r.ok) return { ok: false, reason: r.error ?? 'not ok' };
  if (!r.target || r.target.trim().length === 0) return { ok: false, reason: 'empty target' };
  return { ok: true };
}
