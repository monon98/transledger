/**
 * 基础设施层：Google 内部 translateHtml 节点实现（Chrome 网页翻译逆向接口）。
 * 非官方接口，可能随时失效，仅供验证/备选。
 */

import type { TranslationNode, TranslateRequest, TranslateResponse } from '../../../domain/translation/node-port.js';
import { proxyFetch } from '../../proxy/proxy-fetch.js';
import { GoogleInternalTranslateResponseSchema, type GoogleInternalTranslateResponse } from '../../../domain/translation/api-schemas.js';

/** Google 内部 translateHtml 节点。 */
export class GoogleInternalNode implements TranslationNode {
  id = 'google-internal';
  type = 'free';
  enabled = false; // 默认关闭，需用户手动启用
  maxChars = 4000;
  adult = false;

  /**
   * 调用 translate-pa.googleapis.com/v1/translateHtml。
   * @param req 翻译请求。
   * @returns 翻译响应。
   */
  async translate(req: TranslateRequest): Promise<TranslateResponse> {
    try {
      const url = 'https://translate-pa.googleapis.com/v1/translateHtml';
      const apiKey = 'AIzaSyATBXajvzQLTDHEQbcpq0Ihe0vWDHmO520';
      const sourceLang = req.sourceLang || 'auto';
      const targetLang = req.targetLang || 'zh-CN';
      const payload = JSON.stringify([
        [[req.text], sourceLang, targetLang],
        'wt_lib',
      ]);
      const res = await proxyFetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json+protobuf',
          'X-Goog-API-Key': apiKey,
        },
        body: payload,
      }, req.proxy);
      if (!res.ok) return { text: '', ok: false, error: `HTTP ${res.status}`, status: res.status };
      const rawData = await res.json();
      const data: unknown = GoogleInternalTranslateResponseSchema.parse(rawData);
      // 尝试多种响应结构提取译文
      let text = '';
      if (Array.isArray(data)) {
        if (Array.isArray(data[0]) && Array.isArray(data[0][0])) {
          const arr: unknown[] = data[0][0];
          text = arr.map((x: unknown) => (typeof x === 'string' ? x : '')).join('');
        } else if (typeof data[0] === 'string') {
          text = data[0];
        } else if (data[0] && typeof data[0][0] === 'string') {
          text = data[0][0];
        }
      }
      if (!text && typeof data === 'string') text = data;
      const resp: TranslateResponse = { text, ok: !!text };
      if (!text) resp.error = 'empty response';
      return resp;
    } catch (e) {
      return { text: '', ok: false, error: String(e) };
    }
  }
}
