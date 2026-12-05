import type { TranslationNode, TranslateRequest, TranslateResponse } from '../../../domain/translation/node-port.js';

export class AlibabaNode implements TranslationNode {
  id = 'alibaba';
  type = 'free';
  enabled = true;
  maxChars = 5000;
  adult = false;
  async translate(req: TranslateRequest): Promise<TranslateResponse> {
    try {
      const res = await fetch('https://translate.alibaba.com/api/translate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sourceText: req.text, sourceLanguage: 'auto', targetLanguage: req.targetLang }) });
      const data = await res.json() as any;
      return { text: data?.translatedText ?? req.text, ok: res.ok };
    } catch (e) { return { text: '', ok: false, error: String(e) }; }
  }
}
