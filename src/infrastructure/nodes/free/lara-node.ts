import type { TranslationNode, TranslateRequest, TranslateResponse } from '../../../domain/translation/node-port.js';

export class LaraNode implements TranslationNode {
  id = 'lara';
  type = 'free';
  enabled = true;
  maxChars = 5000;
  adult = false;
  async translate(req: TranslateRequest): Promise<TranslateResponse> {
    try {
      const res = await fetch('https://api.lara-translate.com/v1/translate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: req.text, source: 'auto', target: req.targetLang }) });
      const data = await res.json() as any;
      return { text: data?.translation ?? req.text, ok: res.ok };
    } catch (e) { return { text: '', ok: false, error: String(e) }; }
  }
}
