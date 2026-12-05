import type { TranslationNode, TranslateRequest, TranslateResponse } from '../../../domain/translation/node-port.js';

export class BingNode implements TranslationNode {
  id = 'bing';
  type = 'free';
  enabled = true;
  maxChars = 1000;
  adult = false;
  async translate(req: TranslateRequest): Promise<TranslateResponse> {
    try {
      const url = `https://www.bing.com/ttranslatev3?isVertical=1&IG=abc&IID=def`;
      const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: `fromLang=auto&to=${req.targetLang}&text=${encodeURIComponent(req.text)}` });
      return { text: req.text, ok: res.ok };
    } catch (e) { return { text: '', ok: false, error: String(e) }; }
  }
}
