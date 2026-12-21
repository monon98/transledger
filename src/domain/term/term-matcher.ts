/**
 * 统一术语匹配器（大小写敏感、字面量精确匹配）。
 *
 * 规则（占位替换、门禁、联动重置、频次统计、自动派生、重译标记共用）：
 * - 大小写严格匹配：`US` 与 `us`、`Mars` 与 `mars` 是不同术语，任何环节不做大小写折叠。
 * - 词条按字面量匹配，不作为正则解释。
 * - 术语首/尾字符是 ASCII 词字符（A-Za-z0-9_）时加 ASCII 词边界，防止短词命中更长单词：
 *   `Robert` 命中 `Robert's`（撇号不是词字符），但不命中 `Roberts`；`Tiff` 不命中 `Tiffany`。
 * - 含空格、符号或 CJK 的词条在非词字符侧不设边界（如 `New York`、`主菜单` 按字面量匹配）。
 */

/** 判断字符是否为 ASCII 词字符（与 JS 正则词边界保持一致的 ASCII 集合）。 */
function isAsciiWordChar(ch: string | undefined): boolean {
  return !!ch && /[A-Za-z0-9_]/.test(ch);
}

/** 转义正则元字符，保证术语按字面量匹配。 */
export function escapeTermRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 构造统一术语匹配正则（返回带 g 标志的新实例；大小写敏感、无任何 i/case folding）。 */
export function termMatchRegex(term: string): RegExp {
  const t = String(term ?? '');
  const first = t[0];
  const last = t[t.length - 1];
  const left = isAsciiWordChar(first) ? '(?<![A-Za-z0-9_])' : '';
  const right = isAsciiWordChar(last) ? '(?![A-Za-z0-9_])' : '';
  return new RegExp(`${left}${escapeTermRegExp(t)}${right}`, 'g');
}

/** 文本是否包含术语（大小写敏感 + 统一词边界）。 */
export function containsTerm(text: string, term: string): boolean {
  if (!text || !term) return false;
  // 统一匹配器是字面量匹配（仅首尾可能有词边界断言），命中必然蕴含字面量出现：
  // 先用原生 includes 预筛，只对候选构造正则，避免逐术语 new RegExp 的开销（结果严格等价）。
  if (!String(text).includes(String(term))) return false;
  return termMatchRegex(term).test(text);
}

/** 替换文本中全部术语匹配（大小写敏感 + 统一词边界），返回替换后文本与命中数。 */
export function replaceTermMatches(
  text: string,
  term: string,
  replacer: (matched: string) => string,
): { text: string; count: number } {
  if (!text || !term) return { text, count: 0 };
  let count = 0;
  const out = text.replace(termMatchRegex(term), (m) => {
    count++;
    return replacer(m);
  });
  return { text: out, count };
}
