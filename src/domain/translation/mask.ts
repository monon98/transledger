/**
 * 翻译领域：术语掩码/还原，保护术语在翻译过程中不被改动。
 */

/** 掩码结果。 */
export interface MaskResult { masked: string; tokens: string[]; }

/**
 * 将术语替换为占位标记 XNAME{i}X，便于翻译后还原。
 * @param text 原始文本。
 * @param terms 需要掩码的术语列表。
 * @returns 掩码后的文本与术语 token 列表。
 */
export function maskTerms(text: string, terms: string[]): MaskResult {
  const tokens: string[] = [];
  let out = text;
  for (const term of terms) {
    // 转义正则特殊字符
    const re = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g');
    out = out.replace(re, (m) => {
      const idx = tokens.length;
      tokens.push(m);
      return `XNAME${idx}X`;
    });
  }
  return { masked: out, tokens };
}

/**
 * 将掩码标记还原为原始术语。
 * @param masked 掩码后的文本。
 * @param tokens 术语 token 列表。
 * @returns 还原后的文本。
 * @throws 若缺少标记或存在残留标记则抛出错误。
 */
export function unmaskTerms(masked: string, tokens: string[]): string {
  let out = masked;
  for (let i = 0; i < tokens.length; i++) {
    const token = `XNAME${i}X`;
    if (!out.includes(token)) throw new Error(`missing marker ${token}`);
    out = out.split(token).join(tokens[i]);
  }
  if (/XNAME\d+X/.test(out)) throw new Error('leftover marker');
  return out;
}
