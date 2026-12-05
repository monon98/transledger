import type { TranslationNode, TranslateRequest, TranslateResponse } from '../../../domain/translation/node-port.js';

export class MyMemoryNode implements TranslationNode {
  id = 'mymemory';
  type = 'free';
  enabled = true;
  maxChars = 500;
  adult = false;
  async translate(req: TranslateRequest): Promise<TranslateResponse> {
    try {
      const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(req.text)}&langpair=auto|${req.targetLang}`;
      const res = await fetch(url);
      const data = await res.json() as any;
      return { text: data?.responseData?.translatedText ?? '', ok: res.ok };
    } catch (e) { return { text: '', ok: false, error: String(e) }; }
  }
}
