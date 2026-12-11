/**
 * 基础设施层：Lara 翻译节点实现。
 */

import type { TranslationNode, TranslateRequest, TranslateResponse } from '../../../domain/translation/node-port.js';
import { proxyFetch } from '../../proxy/proxy-fetch.js';
import { LaraTranslateResponseSchema, type LaraTranslateResponse } from '../../../domain/translation/api-schemas.js';

/** Lara 翻译节点。 */
export class LaraNode implements TranslationNode {
  id = 'lara';
  type = 'free';
  enabled = true;
  maxChars = 5000;
  adult = false;
  /**
   * 调用 Lara 翻译接口。
   * @param req 翻译请求。
   * @returns 翻译响应。
   */
  async translate(req: TranslateRequest): Promise<TranslateResponse> {
    try {
      const res = await proxyFetch('https://api.lara-translate.com/v1/translate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: req.text, source: 'auto', target: req.targetLang }) }, req.proxy);
      const rawData = await res.json();
      const data = LaraTranslateResponseSchema.parse(rawData) as LaraTranslateResponse;
      const text = String(data.translation ?? data.translatedText ?? data.result ?? data.responseData?.translatedText ?? '');
      return { text, ok: res.ok && text.length > 0 };
    } catch (e) { return { text: '', ok: false, error: String(e) }; }
  }
}
