import { describe, expect, it } from 'vitest';
import {
  ApiError,
  apiErrorFromResponse,
  assertApiSuccess,
  extractApiErrorCode,
  extractApiFailureMessage,
} from '../../../web/src/api-error.js';

describe('统一接口错误契约', () => {
  it('HTTP 失败保留状态码、后端说明与业务码', () => {
    const error = apiErrorFromResponse(409, 'Conflict', {
      code: 'task-state-changed',
      error: 'conflict',
      message: '任务状态已变化，请刷新',
    });
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({
      name: 'ApiError',
      status: 409,
      code: 'task-state-changed',
      detail: '任务状态已变化，请刷新',
      message: '409 Conflict：任务状态已变化，请刷新',
    });
    expect(extractApiErrorCode({ ok: false, error: 'use-run', message: '请改用启动接口' })).toBe('use-run');
  });

  it('assertApiSuccess 拦截 HTTP 200 业务失败并携带结构化字段', () => {
    let caught: unknown;
    try {
      assertApiSuccess({ ok: false, code: 'term-busy', error: 'busy', message: '该术语正在翻译' });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ApiError);
    expect(caught).toMatchObject({ status: undefined, code: 'term-busy', message: '该术语正在翻译' });
    expect((caught as ApiError).payload).toEqual({ ok: false, code: 'term-busy', error: 'busy', message: '该术语正在翻译' });
    expect(() => assertApiSuccess({ ok: false })).toThrowError('操作失败');
    expect(() => assertApiSuccess({ error: { code: 'bad-gateway', message: '上游翻译节点失败' } })).toThrowError('上游翻译节点失败');
  });

  it('成功载荷与非业务对象原样返回，不把普通 message 误判为失败', () => {
    const success = { ok: true, id: 'task-1', message: 'accepted' };
    expect(assertApiSuccess(success)).toBe(success);
    const array = [{ ok: true }];
    expect(assertApiSuccess(array)).toBe(array);
    expect(assertApiSuccess(null)).toBeNull();
    expect(extractApiFailureMessage({ ok: true, error: '', message: '已完成' })).toBe('');
  });
});
