/**
 * 基础设施层：Bing 翻译节点实现。
 * 参考 old/translate.api/providers/bing-translate.js：先抓取 translator 页获取 IG/IID/key/token，再调用 ttranslatev3。
 */

import type { TranslationNode, TranslateRequest, TranslateResponse } from '../../../domain/translation/node-port.js';
import { proxyFetch } from '../../proxy/proxy-fetch.js';
import { BingTranslateResponseSchema, type BingTranslateResponse } from '../../../domain/translation/api-schemas.js';

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const CONFIG_TTL = 5 * 60 * 1000;

interface BingConfig { IG: string; IID: string; key: string; token: string; ts: number; }

let cachedConfig: BingConfig | null = null;
let configPromise: Promise<BingConfig> | null = null;

export function mapLang(code: string): string {
  const lower = (code || '').toLowerCase();
  const map: Record<string, string> = {
    zh: 'zh-Hans', 'zh-cn': 'zh-Hans', 'zh-hans': 'zh-Hans', 'zh-sg': 'zh-Hans', 'zh-tw': 'zh-Hant',
    'zh-hant': 'zh-Hant', 'zh-hk': 'zh-Hant', 'zh-mo': 'zh-Hant', auto: 'auto-detect', 'auto-detect': 'auto-detect',
  };
  return map[lower] || code || 'auto-detect';
}

async function fetchConfig(proxy?: { host: string; port: number; protocol: 'http' | 'socks5' }): Promise<BingConfig> {
  const now = Date.now();
  if (cachedConfig && now - cachedConfig.ts < CONFIG_TTL) return cachedConfig as BingConfig;
  if (configPromise) return configPromise;
  configPromise = (async (): Promise<BingConfig> => {
    const res = await proxyFetch('https://cn.bing.com/translator', { method: 'GET', headers: { 'User-Agent': USER_AGENT } }, proxy);
    const html = await res.text();
    const igMatch = html.match(/IG:"([^"]+)"/);
    const iidMatch = html.match(/data-iid="([^"]+)"/);
    const paramsMatch = html.match(/params_AbusePreventionHelper\s?=\s?([^\]]+\])/);
    if (!igMatch || !iidMatch || !paramsMatch) throw new Error('Failed to parse Bing translator config');
    const params = JSON.parse(paramsMatch[1]!);
    const [key, token] = params as [string, string];
    cachedConfig = { IG: igMatch[1]!, IID: iidMatch[1]!, key: key!, token: token!, ts: Date.now() };
    return cachedConfig;
  })();
  try { return await configPromise; }
  finally { configPromise = null; }
}

export class BingNode implements TranslationNode {
  id = 'bing';
  type = 'free';
  enabled = true;
  maxChars = 5000;
  adult = false;

  async translate(req: TranslateRequest): Promise<TranslateResponse> {
    if (!req.text || !req.text.trim()) return { text: '', ok: true };
    try {
      const cfg = await fetchConfig(req.proxy);
      const to = mapLang(req.targetLang);
      const finalTo = to === 'auto-detect' ? 'en' : to;
      const url = `https://cn.bing.com/ttranslatev3?isVertical=1&IG=${encodeURIComponent(cfg.IG)}&IID=${encodeURIComponent(cfg.IID)}`;
      const body = new URLSearchParams({
        fromLang: mapLang(req.sourceLang || 'auto'),
        text: req.text,
        to: finalTo,
        token: cfg.token,
        key: cfg.key,
        tryFetchingGenderDebiasedTranslations: 'true',
      });
      const res = await proxyFetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': USER_AGENT,
          'Referer': 'https://cn.bing.com/translator',
        },
        body: body.toString(),
      }, req.proxy);
      const rawData = await res.json();
      const data = BingTranslateResponseSchema.parse(rawData);
      const firstText = (v: NonNullable<BingTranslateResponse>[number] | undefined): string => {
        if (v && typeof v === 'object' && 'translations' in v) {
          const tr = (v as { translations?: unknown }).translations;
          if (Array.isArray(tr) && tr[0] && typeof tr[0] === 'object' && 'text' in tr[0]) {
            return String((tr[0] as { text?: unknown }).text ?? '');
          }
        }
        return '';
      };
      const text = Array.isArray(data) ? firstText(data[0]) : firstText(data);
      return { text, ok: res.ok && text.length > 0 };
    } catch (e) {
      cachedConfig = null;
      return { text: '', ok: false, error: String(e) };
    }
  }
}
