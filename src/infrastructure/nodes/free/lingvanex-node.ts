import type { TranslationNode, TranslateRequest, TranslateResponse } from '../../../domain/translation/node-port.js';

export class LingvanexNode implements TranslationNode {
  id = 'lingvanex';
  type = 'free';
  enabled = true;
  maxChars = 5000;
  adult = false;
  async translate(req: TranslateRequest): Promise<TranslateResponse> {
    try {
      const res = await fetch('https://api-b2b.backenster.com/b1/api/v3/translate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ platform: 'api', text: req.text, to: req.targetLang, from: 'auto' }) });
      const data = await res.json() as any;
      return { text: data?.result ?? req.text, ok: res.ok };
    } catch (e) { return { text: '', ok: false, error: String(e) }; }
  }
}
