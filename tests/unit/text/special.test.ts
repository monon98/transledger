import { describe, it, expect } from 'vitest';
import { normalizeText, classifyAdult, processSpecialText } from '../../../src/domain/text/special.js';

describe('special text', () => {
  it('normalizes NFC and removes zero-width', () => {
    const t = 'a\u200Bb';
    expect(normalizeText(t)).toBe('ab');
  });
  it('classifies adult by keyword', () => {
    expect(classifyAdult('hello porn world', ['porn'])).toBe(true);
    expect(classifyAdult('hello world', ['porn'])).toBe(false);
  });
  it('skips empty', () => {
    const r = processSpecialText('   ', []);
    expect(r.skipped).toBe(true);
  });
});
