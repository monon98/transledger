import { describe, it, expect } from 'vitest';
import { diffTokens } from '../../../web/src/utils.js';

describe('diffTokens', () => {
  it('identical text is all eq', () => {
    expect(diffTokens('你好世界 hello', '你好世界 hello')).toEqual([{ type: 'eq', text: '你好世界 hello' }]);
  });

  it('marks deleted and inserted runs around equal parts', () => {
    const parts = diffTokens('攻击 Dragon 现在', '攻击 Zephyr 现在出发');
    const joined = (t: string) => parts.filter((p) => p.type === t).map((p) => p.text).join('');
    expect(joined('eq')).toBe('攻击  现在');
    expect(joined('del')).toBe('Dragon');
    expect(joined('ins')).toBe('Zephyr出发');
  });

  it('empty sides produce only ins/del', () => {
    expect(diffTokens('', 'abc')).toEqual([{ type: 'ins', text: 'abc' }]);
    expect(diffTokens('abc', '')).toEqual([{ type: 'del', text: 'abc' }]);
    expect(diffTokens('', '')).toEqual([]);
  });

  it('reconstruction: eq+del rebuilds a, eq+ins rebuilds b', () => {
    const a = '打开{door}，获得 10 金币！';
    const b = '打开{chest}，获得 25 金币！';
    const parts = diffTokens(a, b);
    expect(parts.filter((p) => p.type !== 'ins').map((p) => p.text).join('')).toBe(a);
    expect(parts.filter((p) => p.type !== 'del').map((p) => p.text).join('')).toBe(b);
  });
});
