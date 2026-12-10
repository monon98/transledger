/**
 * 基础设施层：Lingvanex 翻译节点实现。
 */

import type { TranslationNode, TranslateRequest, TranslateResponse } from '../../../domain/translation/node-port.js';
import { proxyFetch } from '../../proxy/proxy-fetch.js';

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
      const data = await res.json() as unknown as { result?: unknown; translatedText?: unknown; translation?: unknown; responseData?: { translatedText?: unknown } };
      const text = String(data?.translatedText ?? data?.translation ?? data?.result ?? data?.responseData?.translatedText ?? '');
      return { text: String(data?.result ?? ''), ok: res.ok && text.length > 0 };
    } catch (e) { return { text: '', ok: false, error: String(e) }; }
  }
}
