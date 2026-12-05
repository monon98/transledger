/**
 * 基础设施层：付费 API 节点抽象基类。
 */

import type { TranslationNode, TranslateRequest, TranslateResponse } from '../../../domain/translation/node-port.js';

/** 付费 API 节点抽象。 */
export abstract class PaidApiNode implements TranslationNode {
  abstract id: string;
  type = 'paid';
  enabled = false;
  abstract maxChars: number;
  adult = true;
  budgetRemaining = 0;
  /**
   * 默认实现：检查启用与预算，未实现具体翻译。
   * @param _req 翻译请求（未使用）。
   * @returns 翻译响应。
   */
  async translate(_req: TranslateRequest): Promise<TranslateResponse> {
    if (!this.enabled) return { text: '', ok: false, error: 'paid node disabled' };
    if (this.budgetRemaining <= 0) return { text: '', ok: false, error: 'budget exhausted' };
    return { text: '', ok: false, error: 'not implemented' };
  }
}
