export interface MaskResult { masked: string; tokens: string[]; }

export function maskTerms(text: string, terms: string[]): MaskResult {
  const tokens: string[] = [];
  let out = text;
  for (const term of terms) {
    const re = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g');
    out = out.replace(re, (m) => {
      const idx = tokens.length;
      tokens.push(m);
      return `XNAME${idx}X`;
    });
  }
  return { masked: out, tokens };
}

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
