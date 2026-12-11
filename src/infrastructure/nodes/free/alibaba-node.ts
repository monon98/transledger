/**
 * 基础设施层：阿里翻译免费节点实现。
 */

import type { TranslationNode, TranslateRequest, TranslateResponse } from '../../../domain/translation/node-port.js';
import { proxyFetch } from '../../proxy/proxy-fetch.js';
import { AlibabaTranslateResponseSchema, type AlibabaTranslateResponse } from '../../../domain/translation/api-schemas.js';

/** 阿里翻译免费节点。 */
export class AlibabaNode implements TranslationNode {
  id = 'alibaba';
  type = 'free';
  enabled = true;
  maxChars = 5000;
  adult = false;
  /**
   * 调用阿里翻译接口。
   * @param req 翻译请求。
   * @returns 翻译响应。
   */
  async translate(req: TranslateRequest): Promise<TranslateResponse> {
    try {
      const res = await proxyFetch('https://translate.alibaba.com/api/translate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sourceText: req.text, sourceLanguage: 'auto', targetLanguage: req.targetLang }) }, req.proxy);
      const rawData = await res.json();
      const data = AlibabaTranslateResponseSchema.parse(rawData) as AlibabaTranslateResponse;
      const text = String(data.translatedText ?? data.translation ?? data.result ?? data.responseData?.translatedText ?? '');
      return { text, ok: res.ok && text.length > 0 };
    } catch (e) { return { text: '', ok: false, error: String(e) }; }
  }
}
