import type { TranslationNode, TranslateRequest, TranslateResponse } from '../../../domain/translation/node-port.js';

export class GoogleFreeNode implements TranslationNode {
  id = 'google-free';
  type = 'free';
  enabled = true;
  maxChars = 2500;
  adult = false;

  async translate(req: TranslateRequest): Promise<TranslateResponse> {
    try {
      const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${req.targetLang}&dt=t&q=${encodeURIComponent(req.text)}`;
      const res = await fetch(url);
      if (!res.ok) return { text: '', ok: false, error: `HTTP ${res.status}` };
      const data = await res.json() as any;
      const text = Array.isArray(data?.[0]) ? data[0].map((x: any) => x[0]).join('') : '';
      return { text, ok: true };
    } catch (e) {
      return { text: '', ok: false, error: String(e) };
    }
  }
}
