/**
 * 基础设施层：MyMemory 翻译节点实现。
 */

import type { TranslationNode, TranslateRequest, TranslateResponse } from '../../../domain/translation/node-port.js';
import { proxyFetch } from '../../proxy/proxy-fetch.js';
import { MyMemoryTranslateResponseSchema, type MyMemoryTranslateResponse } from '../../../domain/translation/api-schemas.js';

/** MyMemory 翻译节点。 */
export class MyMemoryNode implements TranslationNode {
  id = 'mymemory';
  type = 'free';
  enabled = true;
  maxChars = 90;
  adult = false;
  /**
   * 调用 MyMemory 翻译接口。
   * @param req 翻译请求。
   * @returns 翻译响应。
   */
  async translate(req: TranslateRequest): Promise<TranslateResponse> {
    try {
      const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(req.text)}&langpair=auto|${req.targetLang}`;
      const res = await proxyFetch(url, undefined, req.proxy);
      const rawData = await res.json();
      const data = MyMemoryTranslateResponseSchema.parse(rawData) as MyMemoryTranslateResponse;
      const text = String(data.responseData?.translatedText ?? data.translatedText ?? data.translation ?? data.result ?? '');
      return { text, ok: res.ok && text.length > 0 };
    } catch (e) { return { text: '', ok: false, error: String(e) }; }
  }
}
