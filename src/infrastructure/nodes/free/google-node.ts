/**
 * 基础设施层：Google 免费翻译节点实现。
 */

import type { TranslationNode, TranslateRequest, TranslateResponse } from '../../../domain/translation/node-port.js';
import { proxyFetch } from '../../proxy/proxy-fetch.js';
import { GoogleFreeTranslateResponseSchema, type GoogleFreeTranslateResponse } from '../../../domain/translation/api-schemas.js';

/** Google 免费翻译节点。 */
export class GoogleFreeNode implements TranslationNode {
  id = 'google-free';
  type = 'free';
  enabled = true;
  maxChars = 2000;
  adult = false;

  /**
   * 调用 Google 翻译接口并解析返回文本。
   * @param req 翻译请求。
   * @returns 翻译响应。
   */
  async translate(req: TranslateRequest): Promise<TranslateResponse> {
    try {
      const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${req.targetLang}&dt=t&q=${encodeURIComponent(req.text)}`;
      const res = await proxyFetch(url, undefined, req.proxy);
      if (!res.ok) return { text: '', ok: false, error: `HTTP ${res.status}`, status: res.status };
      const rawData = await res.json();
      const data = GoogleFreeTranslateResponseSchema.parse(rawData) as GoogleFreeTranslateResponse;
      const first = Array.isArray(data) ? data[0] : undefined;
      const text = Array.isArray(first) ? first.map((seg) => { 
        if (Array.isArray(seg)) {
          const firstSeg = seg[0];
          if (firstSeg != null) return String(firstSeg);
        }
        return ''; 
      }).join('') : '';
      return { text, ok: text.length > 0 };
    } catch (e) {
      return { text: '', ok: false, error: String(e) };
    }
  }
}
