export interface TranslateRequest { text: string; sourceLang?: string; targetLang: string; }
export interface TranslateResponse { text: string; ok: boolean; error?: string; }
export interface TranslationNode {
  id: string;
  type: string;
  enabled: boolean;
  maxChars: number;
  adult: boolean;
  translate(req: TranslateRequest): Promise<TranslateResponse>;
}
