import { describe, it, expect } from 'vitest';
import { classifyTranslationFailure, isProxyRetryable, isProviderSwitch } from '../../../src/application/translation/failure-classifier.js';

describe('failure classifier', () => {
  it('rate limited by 429', () => {
    expect(classifyTranslationFailure({ ok: false, text: '', error: 'boom' }, 429)).toBe('rate_limited');
  });
  it('rate limited by HTTP 429 error text without status', () => {
    expect(classifyTranslationFailure({ ok: false, text: '', error: 'HTTP 429' })).toBe('rate_limited');
    // 数字串中的 429 子串不应误判（1429 不是状态码）
    expect(classifyTranslationFailure({ ok: false, text: '', error: 'request 1429 failed' })).not.toBe('rate_limited');
  });
  it('rate limited by message', () => {
    expect(classifyTranslationFailure({ ok: false, text: '', error: 'Too many requests' })).toBe('rate_limited');
    expect(classifyTranslationFailure({ ok: false, text: '', error: 'rate limit exceeded' })).toBe('rate_limited');
  });
  it('quota exhausted', () => {
    expect(classifyTranslationFailure({ ok: false, text: '', error: 'quota exhausted' })).toBe('quota_exhausted');
    expect(classifyTranslationFailure({ ok: false, text: '', error: 'limit exceeded' })).toBe('quota_exhausted');
  });
  it('node error network/timeout/5xx', () => {
    expect(classifyTranslationFailure({ ok: false, text: '', error: 'ETIMEDOUT' })).toBe('node_error');
    expect(classifyTranslationFailure({ ok: false, text: '', error: 'fetch failed' })).toBe('node_error');
    expect(classifyTranslationFailure({ ok: false, text: '', error: 'ECONNRESET' })).toBe('node_error');
    expect(classifyTranslationFailure({ ok: false, text: '', error: 'timeout' })).toBe('node_error');
    expect(classifyTranslationFailure({ ok: false, text: '', error: 'server error' }, 500)).toBe('node_error');
    expect(classifyTranslationFailure({ ok: false, text: '', error: '503 service' })).toBe('node_error');
  });
  it('invalid result empty', () => {
    expect(classifyTranslationFailure({ ok: true, text: '' })).toBe('invalid_result');
    expect(classifyTranslationFailure({ ok: false, text: '' })).toBe('invalid_result');
  });
  it('rejected phrases', () => {
    expect(classifyTranslationFailure({ ok: true, text: "I cannot translate this" })).toBe('rejected');
    expect(classifyTranslationFailure({ ok: true, text: "I'm sorry, I am unable to help" })).toBe('rejected');
    expect(classifyTranslationFailure({ ok: true, text: 'I refuse to translate' })).toBe('rejected');
  });
  it('unknown otherwise', () => {
    expect(classifyTranslationFailure({ ok: true, text: 'some translation' })).toBe('unknown');
  });
  it('helpers', () => {
    expect(isProxyRetryable('node_error')).toBe(true);
    expect(isProxyRetryable('rejected')).toBe(false);
    expect(isProviderSwitch('rejected')).toBe(true);
    expect(isProviderSwitch('node_error')).toBe(false);
  });
});