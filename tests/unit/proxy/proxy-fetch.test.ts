import { describe, expect, it } from 'vitest';
import { pickRotatingEndpoint } from '../../../src/infrastructure/proxy/proxy-fetch.js';

type TestEndpoint = { id: string; healthy: boolean };

const endpoints: TestEndpoint[] = [
  { id: 'b', healthy: true },
  { id: 'a', healthy: true },
  { id: 'c', healthy: true },
  { id: 'down', healthy: false },
];

describe('proxy-fetch 自动代理端点轮转', () => {
  it('空闲端点按 id 排序并在每次选择后轮转', () => {
    const first = pickRotatingEndpoint(endpoints, new Set(), 2, 0);
    expect(first.endpoint?.id).toBe('a');
    expect(first.nextCursor).toBe(1);

    const second = pickRotatingEndpoint(endpoints, new Set(), 2, first.nextCursor);
    expect(second.endpoint?.id).toBe('b');
    expect(second.nextCursor).toBe(2);

    const third = pickRotatingEndpoint(endpoints, new Set(), 2, second.nextCursor);
    expect(third.endpoint?.id).toBe('c');
    expect(third.nextCursor).toBe(3);
  });

  it('跳过不健康与占用中的端点，游标继续前进', () => {
    const picked = pickRotatingEndpoint(endpoints, new Set(['a']), 2, 0);
    expect(picked.endpoint?.id).toBe('b');
    expect(picked.nextCursor).toBe(1);
  });

  it('达到并发上限或没有空闲端点时不选取且不推进游标', () => {
    expect(pickRotatingEndpoint(endpoints, new Set(['a', 'b']), 2, 5)).toEqual({ endpoint: undefined, nextCursor: 5 });
    expect(pickRotatingEndpoint(endpoints, new Set(['a', 'b', 'c']), 4, 5)).toEqual({ endpoint: undefined, nextCursor: 5 });
    expect(pickRotatingEndpoint([{ id: 'down', healthy: false }], new Set(), 4, 5)).toEqual({ endpoint: undefined, nextCursor: 5 });
  });

  it('只有一个空闲端点时每次仍选中它，游标持续递增供后续恢复使用', () => {
    const picked = pickRotatingEndpoint([{ id: 'only', healthy: true }], new Set(), 1, 1_000_001);
    expect(picked.endpoint?.id).toBe('only');
    expect(picked.nextCursor).toBe(2);
  });
});
