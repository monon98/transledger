/**
 * 基础设施层：Bilibili 翻译节点实现（回退用）。
 */

import type { TranslationNode, TranslateRequest, TranslateResponse } from '../../../domain/translation/node-port.js';
import { proxyFetch } from '../../proxy/proxy-fetch.js';

/** Bilibili 翻译节点。 */
export class BilibiliNode implements TranslationNode {
  id = 'bilibili';
  type = 'free';
  enabled = true;
  maxChars = 450;
  adult = false;
  /**
   * 调用 Bilibili 接口（当前仅作回退）。
   * @param req 翻译请求。
   * @returns 翻译响应。
   */
  async translate(req: TranslateRequest): Promise<TranslateResponse> {
    // Bilibili 无稳定免费翻译 API，标记未实现
    return { text: '', ok: false, error: 'not implemented' };
  }
}
