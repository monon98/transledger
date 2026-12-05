import type { GlossaryTerm } from '../translation/entry.js';

export function applyGlossary(text: string, terms: GlossaryTerm[]): string {
  let out = text;
  for (const t of terms) {
    if (t.type === 'fixed' && t.fixedRendering) {
      const re = new RegExp(t.term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g');
      out = out.replace(re, t.fixedRendering);
    }
  }
  return out;
}
