/**
 * 翻译失败分类器。
 */

export type TranslationErrorType = 'node_error' | 'rejected' | 'rate_limited' | 'quota_exhausted' | 'invalid_result' | 'unknown';

const REJECTION_PHRASES = ['i cannot', "i'm sorry", 'i am unable', 'cannot translate', 'refuse'];

export function classifyTranslationFailure(
  resp: { ok: boolean; text?: string; error?: string; source?: string; sourceText?: string },
  httpStatus?: number,
  sourceOrOpts?: string | { source?: string; sourceText?: string }
): TranslationErrorType {
  const msg = (resp?.error ?? '').toLowerCase();
  const text = (resp?.text ?? '').trim();
  const sourceText = (typeof sourceOrOpts === 'string' ? sourceOrOpts : (sourceOrOpts?.sourceText ?? sourceOrOpts?.source)) ?? (resp?.sourceText ?? resp?.source) ?? '';
  // 1. rate limited
  if (httpStatus === 429 || /\b429\b/.test(msg) || msg.includes('too many requests') || msg.includes('rate limit')) {
    return 'rate_limited';
  }
  // 2. quota exhausted
  if (msg.includes('quota') || msg.includes('exhausted') || msg.includes('limit exceeded')) {
    return 'quota_exhausted';
  }
  // 3. node error: network/timeout/5xx/empty transport
  if (
    msg.includes('econnreset') ||
    msg.includes('etimedout') ||
    msg.includes('fetch failed') ||
    msg.includes('timeout') ||
    msg.includes('econn') ||
    (httpStatus !== undefined && httpStatus >= 500) ||
    /\b5\d{2}\b/.test(msg)
  ) {
    return 'node_error';
  }
  // transport failed with non-ok and no text
  if (resp?.ok === false && text === '' && msg !== '') {
    if (msg.includes('network') || msg.includes('socket') || msg.includes('aborted')) return 'node_error';
  }
  // 4. invalid_result: empty/whitespace or length ratio out of range
  if (text === '') {
    if (resp?.ok) return 'invalid_result';
  }
  if (sourceText && text && sourceText.trim().length > 0) {
    const ratio = text.length / sourceText.trim().length;
    if (ratio < 0.1 || ratio > 10) return 'invalid_result';
  }
  // rejection phrases
  const lowerText = text.toLowerCase();
  if (REJECTION_PHRASES.some(p => lowerText.includes(p))) {
    return 'rejected';
  }
  // if not ok and no specific type
  if (resp?.ok === false) {
    if (text === '') return 'invalid_result';
    return 'unknown';
  }
  // ok but empty
  if (resp?.ok && text === '') return 'invalid_result';
  return 'unknown';
}

export function isProxyRetryable(type: TranslationErrorType): boolean {
  return type === 'node_error';
}

export function isProviderSwitch(type: TranslationErrorType): boolean {
  return type === 'rejected' || type === 'invalid_result' || type === 'rate_limited' || type === 'quota_exhausted' || type === 'unknown';
}