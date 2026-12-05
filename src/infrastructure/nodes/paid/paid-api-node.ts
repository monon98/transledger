import type { TranslationNode, TranslateRequest, TranslateResponse } from '../../../domain/translation/node-port.js';

export abstract class PaidApiNode implements TranslationNode {
  abstract id: string;
  type = 'paid';
  enabled = false;
  abstract maxChars: number;
  adult = true;
  budgetRemaining = 0;
  async translate(_req: TranslateRequest): Promise<TranslateResponse> {
    if (!this.enabled) return { text: '', ok: false, error: 'paid node disabled' };
    if (this.budgetRemaining <= 0) return { text: '', ok: false, error: 'budget exhausted' };
    return { text: '', ok: false, error: 'not implemented' };
  }
}
