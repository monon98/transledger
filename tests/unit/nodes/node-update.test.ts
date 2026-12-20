import { describe, expect, it } from 'vitest';
import {
  ENTRY_CONCURRENCY_MAX,
  ENTRY_CONCURRENCY_MIN,
  parseEntryConcurrencyInput,
  parseNodePatch,
} from '../../../src/domain/nodes/node-update.js';

describe('节点更新请求严格校验', () => {
  it('接受只含 enabled、只含 priority 或二者同时出现的对象', () => {
    expect(parseNodePatch({ enabled: false })).toEqual({ ok: true, value: { enabled: false } });
    expect(parseNodePatch({ priority: 42 })).toEqual({ ok: true, value: { priority: 42 } });
    expect(parseNodePatch({ enabled: true, priority: -7 })).toEqual({ ok: true, value: { enabled: true, priority: -7 } });
    expect(parseNodePatch({ priority: Number.MAX_SAFE_INTEGER })).toEqual({ ok: true, value: { priority: Number.MAX_SAFE_INTEGER } });
    expect(parseNodePatch({ priority: Number.MIN_SAFE_INTEGER })).toEqual({ ok: true, value: { priority: Number.MIN_SAFE_INTEGER } });
  });

  it('拒绝非对象、空对象和未知字段，不静默丢弃字段', () => {
    for (const input of [undefined, null, 'enabled', 1, true, [], [true]]) {
      expect(parseNodePatch(input)).toEqual({ ok: false, error: 'request body must be a JSON object' });
    }
    expect(parseNodePatch({})).toEqual({ ok: false, error: 'enabled or priority is required' });
    expect(parseNodePatch({ max_chars: 900 })).toEqual({ ok: false, error: 'unknown field: max_chars' });
    expect(parseNodePatch({ enabled: true, typo: 1 })).toEqual({ ok: false, error: 'unknown field: typo' });
  });

  it('enabled 只接受布尔值，不做数字或字符串强转', () => {
    for (const enabled of ['true', 'false', 1, 0, null, {}, []]) {
      expect(parseNodePatch({ enabled })).toEqual({ ok: false, error: 'enabled must be a boolean' });
    }
  });

  it('priority 只接受安全整数，拒绝字符串、小数、NaN、Infinity 与越界值', () => {
    for (const priority of ['10', '', 1.5, NaN, Infinity, -Infinity, null, true, {}, [], Number.MAX_SAFE_INTEGER + 1, Number.MIN_SAFE_INTEGER - 1]) {
      expect(parseNodePatch({ priority })).toEqual({ ok: false, error: 'priority must be a safe integer' });
    }
  });
});

describe('全局并发写请求严格校验', () => {
  const expectedError = 'entryConcurrency must be an integer between 1 and 200';

  it('接受 1–200 的 JSON 整数，包括两个边界', () => {
    for (const value of [ENTRY_CONCURRENCY_MIN, 2, 77, ENTRY_CONCURRENCY_MAX]) {
      expect(parseEntryConcurrencyInput({ value })).toEqual({ ok: true, value });
    }
  });

  it('拒绝字符串、布尔值、小数、空值、缺字段、额外字段和非对象', () => {
    for (const input of [undefined, null, '5', 5, [], [5], true]) {
      expect(parseEntryConcurrencyInput(input), JSON.stringify(input)).toEqual({ ok: false, error: 'request body must be a JSON object' });
    }
    expect(parseEntryConcurrencyInput({})).toEqual({ ok: false, error: 'value is required' });
    for (const input of [
      { value: undefined }, { value: '5' }, { value: true }, { value: null }, { value: [] },
      { value: 1.5 }, { value: 'three' }, { value: NaN }, { value: Infinity },
      { value: 0 }, { value: -1 }, { value: 201 }, { value: Number.MAX_SAFE_INTEGER + 1 },
    ]) {
      expect(parseEntryConcurrencyInput(input), JSON.stringify(input)).toEqual({ ok: false, error: expectedError });
    }
    expect(parseEntryConcurrencyInput({ value: 5, extra: true })).toEqual({ ok: false, error: 'unknown field: extra' });
  });
});
