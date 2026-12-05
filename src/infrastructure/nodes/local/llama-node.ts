/**
 * 基础设施层：本地 Llama 节点实现（默认禁用）。
 */

import type { TranslationNode, TranslateRequest, TranslateResponse } from '../../../domain/translation/node-port.js';

/** 本地 Llama 节点。 */
export class LocalLlamaNode implements TranslationNode {
  id = 'local-llama';
  type = 'local';
  enabled = false;
  maxChars = 2000;
  adult = true;
  /**
   * 本地模型默认禁用，直接返回错误。
   * @param _req 翻译请求（未使用）。
   * @returns 翻译响应。
   */
  async translate(_req: TranslateRequest): Promise<TranslateResponse> {
    return { text: '', ok: false, error: 'local model disabled by default' };
  }
}
