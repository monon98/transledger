import { describe, it, expect } from 'vitest';
import { classifyEntryText, isSkippableText } from '../../../src/domain/text/rules.js';

describe('classifyEntryText filterCode switch', () => {
  it('defaults to filtering code snippets (original behavior)', () => {
    expect(classifyEntryText('const x = 1;').skipReason).toBe('code');
    expect(classifyEntryText('$gameVariables.value').skipReason).toBe('code');
    expect(classifyEntryText('box,48,48,0,0').skipReason).toBe('code');
    expect(isSkippableText('const x = 1;')).toBe(true);
  });

  it('releases only skipReason=code rules when filterCode is false', () => {
    expect(classifyEntryText('const x = 1;', { filterCode: false }).skipReason).toBeNull();
    expect(classifyEntryText('$gameVariables.value', { filterCode: false }).skipReason).toBeNull();
    expect(classifyEntryText('box,48,48,0,0', { filterCode: false }).skipReason).toBeNull();
    expect(classifyEntryText('--', { filterCode: false }).skipReason).toBeNull();
    expect(isSkippableText('const x = 1;', { filterCode: false })).toBe(false);
  });

  it('keeps numeric / id / command skips even when code filtering is off', () => {
    expect(classifyEntryText('12345', { filterCode: false }).skipReason).toBe('numeric');
    expect(classifyEntryText('42', { filterCode: false }).skipReason).toBe('numeric');
    expect(classifyEntryText('EV001', { filterCode: false }).skipReason).toBe('id');
    expect(classifyEntryText('Doodads.json', { filterCode: false }).skipReason).toBe('id');
    expect(classifyEntryText('ShowMessage', { filterCode: false }).skipReason).toBe('command');
  });

  it('still translates normal prose and keeps format tags', () => {
    const text = 'Hello world, this is a sentence.';
    expect(classifyEntryText(text, { filterCode: false })).toEqual({ skipReason: null, tags: [] });
    expect(classifyEntryText('Oakshire', { format: 'rvpacker-txt', inGame: true, filterCode: false })).toEqual({ skipReason: null, tags: ['in-game-name'] });
  });
});
