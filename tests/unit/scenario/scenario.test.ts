import { describe, it, expect } from 'vitest';
import { parseImportedTranslated, markRetranslate } from '../../../src/application/scenario/import-translated.js';

describe('scenario 4 import translated', () => {
  it('parses source => target pairs', () => {
    const text = 'Hello => 你好\nWorld => 世界';
    const pairs = parseImportedTranslated(text);
    expect(pairs.length).toBe(2);
    expect(pairs[0].source).toBe('Hello');
    expect(pairs[0].target).toBe('你好');
  });
  it('marks retranslate', () => {
    const pairs = parseImportedTranslated('A => B\nC => D');
    const marked = markRetranslate(pairs, [1]);
    expect(marked[1].markRetranslate).toBe(true);
    expect(marked[0].markRetranslate).toBeUndefined();
  });
});
