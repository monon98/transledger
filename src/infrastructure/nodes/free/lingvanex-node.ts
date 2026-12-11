/**
 * 基础设施层：Lingvanex 翻译节点实现。
 */

import type { TranslationNode, TranslateRequest, TranslateResponse } from '../../../domain/translation/node-port.js';
import { proxyFetch } from '../../proxy/proxy-fetch.js';
import { LingvanexTranslateResponseSchema, type LingvanexTranslateResponse } from '../../../domain/translation/api-schemas.js';

/** Lingvanex 翻译节点。 */
export class LingvanexNode implements TranslationNode {
  id = 'lingvanex';
  type = 'free';
  enabled = true;
  maxChars = 5000;
  adult = false;
  /**
   * 调用 Lingvanex 翻译接口。
   * @param req 翻译请求。
   * @returns 翻译响应。
   */
  async translate(req: TranslateRequest): Promise<TranslateResponse> {
    try {
      const res = await proxyFetch('https://api-b2b.backenster.com/b1/api/v3/translate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ platform: 'api', text: req.text, to: req.targetLang, from: 'auto' }) }, req.proxy);
      const rawData = await res.json();
      const data = LingvanexTranslateResponseSchema.parse(rawData) as LingvanexTranslateResponse;
      const text = String(data.result ?? data.translatedText ?? data.translation ?? data.responseData?.translatedText ?? '');
      return { text, ok: res.ok && text.length > 0 };
    } catch (e) { return { text: '', ok: false, error: String(e) }; }
  }
}
