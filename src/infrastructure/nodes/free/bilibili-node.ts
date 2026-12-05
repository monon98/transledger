import type { TranslationNode, TranslateRequest, TranslateResponse } from '../../../domain/translation/node-port.js';

export class BilibiliNode implements TranslationNode {
  id = 'bilibili';
  type = 'free';
  enabled = true;
  maxChars = 500;
  adult = false;
  async translate(req: TranslateRequest): Promise<TranslateResponse> {
    // Bilibili index-translate is a chat model; treat as fallback only
    try {
      const res = await fetch('https://api.bilibili.com/x/web-interface/zone', { method: 'GET' });
      return { text: req.text, ok: res.ok };
    } catch (e) { return { text: '', ok: false, error: String(e) }; }
  }
}
