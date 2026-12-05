import type { TranslationNode, TranslateRequest, TranslateResponse } from '../../../domain/translation/node-port.js';

export class LocalLlamaNode implements TranslationNode {
  id = 'local-llama';
  type = 'local';
  enabled = false;
  maxChars = 2000;
  adult = true;
  async translate(_req: TranslateRequest): Promise<TranslateResponse> {
    return { text: '', ok: false, error: 'local model disabled by default' };
  }
}
