/**
 * 基础设施层：Bing 翻译节点实现。
 */

import type { TranslationNode, TranslateRequest, TranslateResponse } from '../../../domain/translation/node-port.js';
import { proxyFetch } from '../../proxy/proxy-fetch.js';

/** Bing 翻译节点。 */
export class BingNode implements TranslationNode {
  id = 'bing';
  type = 'free';
  enabled = true;
  maxChars = 5000;
  adult = false;
  /**
   * 调用 Bing 翻译接口。
   * @param req 翻译请求。
   * @returns 翻译响应。
   */
  async translate(req: TranslateRequest): Promise<TranslateResponse> {
    try {
      const url = `https://www.bing.com/ttranslatev3?isVertical=1&IG=abc&IID=def`;
      const res = await proxyFetch(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: `fromLang=auto&to=${req.targetLang}&text=${encodeURIComponent(req.text)}` });
      const data = await res.json() as any;
      const text = Array.isArray(data) ? (data[0]?.translations?.[0]?.text ?? '') : (data?.translations?.[0]?.text ?? '');
      return { text, ok: res.ok && text.length > 0 };
    } catch (e) { return { text: '', ok: false, error: String(e) }; }
  }
}
