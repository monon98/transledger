/**
 * 翻译领域：翻译节点接口与请求/响应类型定义。
 */

/** 翻译请求。 */
export interface TranslateRequest { text: string; sourceLang?: string; targetLang: string; proxy?: { host: string; port: number; protocol: 'http' | 'socks5' } | undefined; }
/** 翻译响应。 */
export interface TranslateResponse { text: string; ok: boolean; error?: string; status?: number; }
/** 翻译节点抽象，所有翻译后端实现此接口。 */
export interface TranslationNode {
  id: string;
  type: string;
  enabled: boolean;
  maxChars: number;
  adult: boolean;
  translate(req: TranslateRequest): Promise<TranslateResponse>;
}
