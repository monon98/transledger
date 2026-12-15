/**
 * 文本预处理领域：文本规范化与可跳过文本判定（纯代码、纯数字、大驼峰指令）。
 * 翻译规则的注册表与组合见 rules.ts；本文件只提供单项谓词。
 */

/** 特殊文本处理结果。 */
export interface SpecialTextResult { normalized: string; skipped: boolean; reason?: string; }

// 控制字符与零宽字符的匹配正则
const CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F]/g;
const ZERO_WIDTH = /[\u200B-\u200D\uFEFF]/g;

/**
 * 规范化文本：NFC 归一化、移除零宽/控制字符、首尾空白裁剪。
 * @param text 原始文本。
 * @returns 规范化后的文本。
 */
export function normalizeText(text: string): string {
  let t = text.normalize('NFC');
  t = t.replace(ZERO_WIDTH, '');
  t = t.replace(CONTROL_CHARS, '');
  return t.trim();
}

/**
 * 判断文本是否为纯代码（保守判定：宁可漏判进翻译路径，不可误判跳过真文本）。
 *
 * 命中（跳过翻译，原文即译文）：
 *  - 围栏代码块（含 ```）
 *  - 以代码关键字（function/const/let/var/class/interface/import/export/return）开头且含代码标点 [{}();=]
 *  - 控制语句 if(/for(/while(
 *  - 箭头函数/映射符号 =>
 *  - 赋值式 `ident = ...` 且词元数 ≤ 6
 *  - cmdlet 形式（大写 Verb-Noun + 空格 + -参数）：Add-Type -TypeDefinition @
 *  - 命令参数串（单个单词 + 逗号分隔的数字参数列）：box,48,48,0,0
 *  - 含花括号/分号、词元 ≤ 3、无 ≥3 个小写词、不以句终标点收尾的短串
 *
 * 不命中示例：含关键字的正常句（"return the sword" 无代码标点）、
 *  占位符+短语（"{name} says hello" 小写词 ≥3）、以句号问号收尾的句子。
 * @param text 待判定文本。
 * @returns 是否为纯代码。
 */
export function isPureCodeText(text: string): boolean {
  const t = text.trim();
  if (t.length === 0) return false;
  if (t.includes('```')) return true;
  const wordTokens = t.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? [];
  const lowerWords = t.match(/\b[a-z][a-z'-]*\b/g) ?? [];
  if (/^(?:function|const|let|var|class|interface|import|export|return)\b/.test(t) && /[{}();=]/.test(t)) return true;
  if (/\b(?:if|for|while)\s*\(/.test(t)) return true;
  if (t.includes('=>')) return true;
  // cmdlet 形式（PowerShell Verb-Noun + -参数）：Add-Type -TypeDefinition @
  if (/^[A-Z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)+\s+-\w+/.test(t)) return true;
  // 命令参数串（单词 + 逗号分隔数字参数）：box,48,48,0,0
  if (/^[A-Za-z_][\w.]*\s*(?:,\s*[+-]?\d+(?:\.\d+)?)+$/.test(t)) return true;
  if (/\b[A-Za-z_][\w.]*\s*=[^=]/.test(t) && wordTokens.length <= 6) return true;
  if (/[{};]/.test(t) && wordTokens.length <= 3 && lowerWords.length < 3 && !/[.!?]\s*$/.test(t)) return true;
  return false;
}

/**
 * 判断文本是否为大驼峰（PascalCase）指令/命令名（无需翻译，原文即命令）。
 *
 * 规则：无空白、长度 ≥ 4、仅含字母数字与下划线、以大写字母开头、
 * 大写字母 ≥ 2 且小写字母 ≥ 1。例：GoTo、PlaySE、ShowMessage 命中；
 * 普通单词 Hello（大写仅 1）、缩略词 OK（无小写）、全大写蛇形 USE_ITEM 不命中。
 * @param text 待判定文本。
 * @returns 是否为大驼峰指令。
 */
export function isPascalCaseCommand(text: string): boolean {
  const t = text.trim();
  if (t.length < 4 || /\s/.test(t)) return false;
  if (!/^[A-Z][A-Za-z0-9_]*$/.test(t)) return false;
  const uppers = (t.match(/[A-Z]/g) ?? []).length;
  const lowers = (t.match(/[a-z]/g) ?? []).length;
  return uppers >= 2 && lowers >= 1;
}

/**
 * 判断文本是否为多 token 命令序列（类名/方法名式指令行，无需翻译）。
 *
 * 规则：2–8 个空白分隔 token；首 token 以大写字母开头；每个 token 须为数字参数
 * （如 -1、17）或标识符（字母/下划线开头、仅含字母数字下划线），且标识符 token
 * 须以大写开头或为驼峰化合物；至少一个 token 为驼峰化合物
 * （含小写且出现小写后紧跟大写，如 TransitionHistory、saveMapPos、clearGui）。
 * 例：TransitionHistory saveMapPos、MapControls clearGui、SmartPath -1 Wait 命中；
 * Thank You、Save Game、Hello World.、iPhone Settings 不命中（无化合物 token、
 * 首 token 小写或含标点）；含纯小写普通词 token 的自然句不命中。
 * @param text 待判定文本。
 * @returns 是否为命令序列。
 */
export function isCommandSequenceText(text: string): boolean {
  const toks = text.trim().split(/\s+/).filter(Boolean);
  if (toks.length < 2 || toks.length > 8) return false;
  if (!/^[A-Z]/.test(toks[0] ?? '')) return false;
  let hasCompound = false;
  for (const tok of toks) {
    if (/^[+-]?\d+(?:\.\d+)?$/.test(tok)) continue;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(tok)) return false;
    if (/[a-z]/.test(tok) && /[a-z][A-Z]/.test(tok)) { hasCompound = true; continue; }
    if (/^[A-Z]/.test(tok)) continue;
    return false;
  }
  return hasCompound;
}

/**
 * 全角数字/标点归一化为半角（０-９ ． ， ％ －），仅供纯数字判定使用，不改变原文。
 */
export function normalizeNumericWidth(text: string): string {
  return text
    .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/．/g, '.')
    .replace(/，/g, ',')
    .replace(/％/g, '%')
    .replace(/－/g, '-');
}

/**
 * 纯数字/编号的判定模式（整串匹配，忽略首尾空白与全角/半角差异）。
 *
 * 纳入（无需翻译，导入时标记 no-translation）：
 *  - 纯整数：42、00123、+7、-3
 *  - 小数：3.14、.5、5.
 *  - 千分位：1,234、1,234,567.89、-1,234.5
 *  - 百分比：50%、12.5%、12.5 %、-1,234.5%
 *  - 纯数字编号串：1-2-3、001-02、1.2.3、1_000、1/2
 *  - 全数字日期：2024-01-15、12/31/2024（目标即原文，日期数字本身无需翻译）
 *  - 数字元组：65,145,65,0.75、2, 2、0, 1, 2（多段逗号分隔的纯数字组，坐标/RGBA 等数据串；含不规范千分位形态 12,34）
 *
 * 不纳入（保持既有翻译路径）：
 *  - 任何含字母者：A1、ABC-123、1e5（科学计数法）、v1.2.3、No.5、第3章
 *  - 货币符号前缀：¥100、$5（金额表述可能需本地化）
 *  - 文字日期：2024年1月1日、Jan 1, 2024（含文字，需翻译/本地化）
 *  - 空格千分位（1 000）、尾随分隔符（1-）等畸形串
 */
const NO_TRANSLATION_RE = /^(?:[+-]?(?:\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d*)?|\.\d+)\s*%?|\d+(?:[-/]\d+)+|\d+(?:\.\d+){2,}|\d+(?:_\d+)+|[+-]?\d+(?:\.\d+)?(?:\s*,\s*[+-]?\d+(?:\.\d+)?)+)$/;

/**
 * 判断文本是否为纯数字/编号（无需翻译）。
 * @param text 待判定文本。
 * @returns 是否命中纯数字/编号模式。
 */
export function isNoTranslationText(text: string): boolean {
  const t = normalizeNumericWidth(text).trim();
  if (t.length === 0) return false;
  return NO_TRANSLATION_RE.test(t);
}

/**
 * 判断文本是否为纯变量引用/表达式（无需翻译，原文即代码）。
 *
 * 命中：
 *  - 纯变量链：$ident(.ident|[index])*，如 $gameVariables.value、$EV029
 *  - 纯 $ 表达式：仅由 $变量链、数字、比较/逻辑运算符与括号组成且含运算符，
 *    如 `248 || $gameMap.mapId`、`=== 0 || $gameSystem.playtime`；剥离变量链后
 *    剩余串只许数字/运算符/括号/空白，混入任何字母即不命中（正文提及 $ 变量不跳过）。
 * @param text 待判定文本。
 * @returns 是否为纯变量引用/表达式。
 */
export function isVariableRefText(text: string): boolean {
  const t = text.trim();
  if (!t.includes('$')) return false;
  if (/^\$[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*|\[[^\s[\]]+\])*$/.test(t)) return true;
  const chain = /\$[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*|\[[^\s[\]]+\])*/g;
  const stripped = t.replace(chain, '');
  if (stripped === t) return false;
  if (/(?:===|!==|==|!=|>=|<=|&&|\|\||[<>!])/.test(t)) {
    return /^[\s0-9.+\-*/%()!<>=&|]+$/.test(stripped);
  }
  // 脚本比较运算符（PowerShell/Batch 形）：$tick % 10 -eq 0、$line -eq 'on
  if (t.length <= 80 && !/[\u3400-\u9fff]/.test(t)) {
    const expr = /^(?:\$[A-Za-z_][\w.]*(?:\s*[-+*/%]\s*(?:\$?[A-Za-z_][\w.]*|\d+(?:\.\d+)?|'[^']*'|"[^"]*"))*|\d+(?:\.\d+)?|'[^']*'|"[^"]*")\s+-(?:eq|ne|lt|le|gt|ge|is|in|like|match|contains|notlike|notmatch|notin)\b/i;
    if (expr.test(t)) return true;
  }
  return false;
}

/**
 * 判断文本是否为纯 ID token（资源编号/标识符，无需翻译）。
 *
 * 命中（均为无空白整串）：
 *  - 字母+2 位以上数字后缀：EV001、fog12、COVID19
 *  - 小写词+1 位数字：fog4、item2
 *  - 数字+2 位以上字母：1080p
 *  - 蛇形单 token（单下划线起，含无数字键名）：item_001、add_enemy、_cw
 *  - 长字母数字交错 token（长度 ≥16、字母数字混合、字母-数字切换 ≥2 次）：编码/哈希串
 *  - 全大写标签+数字参数行（≥2 个全大写词 + 数字 token）：MOUSE ICON 1516
 *
 * 不命中：纯单词/专名（Oakshire、Add）、含空格短语、R2D2/C3PO 类短交错名、单标签词+数字（LEVEL 5）。
 * @param text 待判定文本。
 * @returns 是否为纯 ID token。
 */
export function isIdTokenText(text: string): boolean {
  const t = text.trim();
  // 全大写标签 + 数字参数行（MOUSE ICON 1516）：≥2 个全大写字母词 + ≥1 个纯数字 token，
  // 全 token 仅大写字母/数字（LEVEL 5 类单标签词不命中，仍走翻译路径）
  {
    const toks = t.split(/\s+/).filter(Boolean);
    if (toks.length >= 3 && toks.length <= 5 && toks.every((x) => /^[A-Z0-9]+$/.test(x))) {
      const alpha = toks.filter((x) => /^[A-Z]{3,}$/.test(x));
      const nums = toks.filter((x) => /^\d+$/.test(x));
      if (alpha.length >= 2 && nums.length >= 1) return true;
    }
  }
  if (t.length < 3 || /\s/.test(t)) return false;
  if (/^[A-Za-z]{1,6}\d{2,}$/.test(t)) return true;
  if (/^[a-z]{2,}\d$/.test(t)) return true;
  if (/^\d+[A-Za-z]+$/.test(t)) return true;
  // 蛇形单 token（单下划线起即可，含前导入下划线，如 item_001、add_enemy、_cw）：含下划线且下划线后有单词字符
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(t) && /_[A-Za-z0-9]/.test(t)) return true;
  // 长字母数字交错 token（编码/哈希串）
  if (t.length >= 16 && /^[A-Za-z0-9]+$/.test(t) && /[A-Za-z]/.test(t) && /\d/.test(t)) {
    let transitions = 0;
    let prevDigit: boolean | null = null;
    for (const ch of t) {
      const digit = ch >= '0' && ch <= '9';
      if (prevDigit !== null && digit !== prevDigit) transitions++;
      prevDigit = digit;
    }
    if (transitions >= 2) return true;
  }
  return false;
}

/**
 * 处理特殊文本：规范化并判定是否可跳过（空/纯代码/变量引用/纯数字/ID/大驼峰指令）。
 * 顺序即优先级：empty → code → dollar-ref(code) → no-translation → id → command。
 * @param text 原始文本。
 * @returns 处理结果，可跳过者会被标记 skipped（生产分流请用 rules.ts 注册表）。
 */
/**
 * 判断是否为 notetag 整行（RPG Maker 类单行标签，参数非正文，无需翻译）。
 * 命中：可选转义前缀 + 单个 `<...>` 整行，标签内为短词/数字/冒号参数（≤6 个字母词、无句末标点），如 `<item rarity: 2>`、`<Replace Guard: 853>`、`<Instant Cast>`。
 * 整行含正文的 HTML（如 `<b>Bold</b>`）不命中。
 */
export function isNotetagLineText(text: string): boolean {
  const t = text.trim().replace(/^\\[#]?/, '');
  if (!t) return false;
  const segments = t.split(/\\#/);
  if (segments.length === 1) {
    if (!/^<[^<>]+>$/.test(t)) return false;
    const inner = t.slice(1, -1).trim();
    if (!inner || inner.length > 80) return false;
    if (/[.!?。！？]/.test(inner)) return false;
    const words = inner.match(/[A-Za-z]+/g) ?? [];
    return words.length <= 6;
  }
  // 复合链：多个单标签以 \# 串联（`<Column 1 Variables: 2>\#<mainbust: "Ruksana3_1">`），
  // 每段参数为数字/标识符/短串（先剥引号串与标识符点链再查句子标点）、词数 ≤4
  return segments.every((seg) => {
    const s = seg.trim();
    if (!/^<[^<>]+>$/.test(s)) return false;
    const inner = s.slice(1, -1).trim();
    if (!inner || inner.length > 80) return false;
    const residue = inner
      .replace(/"[^"]*"|'[^']*'/g, ' ')
      .replace(/\$?[A-Za-z_][A-Za-z0-9_.$\[\]]*(?:\([^()]*\))?/g, ' ');
    if (/[.!?。！？]/.test(residue)) return false;
    const words = inner.match(/[A-Za-z]+/g) ?? [];
    return words.length <= 4;
  });
}

/**
 * 判断是否为控制码开头行（RPG Maker 转义序列 \N[x]、\V[x]、\C[x]、\G、\{ 等开头，
 * 且剥离全部转义与方括号参数后无正常句词），如 `\N[1]...`。`\N[1]Hello` 这类含正文的开头不命中。
 */
export function isControlSequenceLineText(text: string): boolean {
  const t = text.trim();
  if (!/^\\/.test(t)) return false;
  const stripped = t.replace(/\\./g, '').replace(/\[[^\]]*\]/g, '');
  return !/[A-Za-z]{3,}/.test(stripped);
}

/**
 * 判断是否为单行函数调用式代码（`$对象.方法(参数)`，无空格整行），如 `$gameTemp.reserveCommonEvent(702)`。
 * 调用括号前不允许空白（`Hello (world)` 类散文不命中），参数串不含 ≥3 字母的正文词（true/false/null 除外）。
 */
export function isCallExpressionCodeText(text: string): boolean {
  const t = text.trim();
  if (!/^\$?[A-Za-z_][A-Za-z0-9_.$\[\]]*\([^()]*\)[;\s]*$/.test(t)) return false;
  const inner = t.slice(t.indexOf('(') + 1, t.lastIndexOf(')')).replace(/"[^"]*"|'[^']*'/g, '');
  const words = (inner.match(/[A-Za-z]{3,}/g) ?? []).filter((w) => w !== 'true' && w !== 'false' && w !== 'null');
  return words.length === 0;
}

/**
 * 判断是否为资源路径（无空白、斜杠分段、末尾斜杠/文件扩展名/三段以上），如 img/doodads/、data/enemies.json。
 * 普通单词斜杠组合（and/or）不命中。
 */
export function isResourcePathText(text: string): boolean {
  const t = text.trim();
  if (!t || /\s/.test(t)) return false;
  if (/^https?:\/\/\S+$/.test(t)) return true;
  // 协议相对 URL 整条（//forums.rpgmakerweb.com/）
  if (/^\/\/\S+$/.test(t)) return true;
  if (!t.includes('/')) return false;
  const body = t.split('/').filter((s) => s !== '');
  if (body.length < 2) return false;
  if (!body.every((s) => /^[A-Za-z0-9_.\-]+$/.test(s))) return false;
  return t.endsWith('/') || body.length >= 3 || (body[body.length - 1]?.includes('.') ?? false);
}

/**
 * 判断是否为「标识符: 数字」式条目（potion: 176、Frame: 2 类编号标签），整串只有标识符与冒号数字组。
 */
export function isColonNumberCodeText(text: string): boolean {
  return /^[A-Za-z][A-Za-z0-9_-]*\s*:\s*-?\d+(?:\s*:\s*-?\d+)*$/.test(text.trim());
}

/**
 * 判断是否为十六进制色值整条（#000、#14151f、#rrggbbaa 类），纯数据值无需翻译。
 */
export function isHexColorText(text: string): boolean {
  return /^#[\da-fA-F]{3,8}$/.test(text.trim());
}

/**
 * 判断是否为纯符号串（无任何字母/数字，如 `--`、`====`、单独 `$`/`-=`）：无可译内容。
 * 纯标点条目（`……`、`！！！`）同样命中；含 CJK 字母者不命中。
 */
export function isPureSymbolText(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  return !/[\p{L}\p{N}]/u.test(t);
}

const ASSET_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp|svg|ico|ogg|mp3|wav|flac|m4a|json|txt|html?|xml|js|css|ts|ttf|otf|woff2?|zip|rpgmvp|rpgmvo|wasm)$/i;

/**
 * 判断是否为文件名整条（无空白、已知资产扩展名结尾，如 `Doodads.json`、`.png`）：资源名无需翻译。
 */
export function isFilenameText(text: string): boolean {
  const t = text.trim();
  if (!t || /\s/.test(t)) return false;
  if (!/^[\w.\-]+$/.test(t)) return false;
  return ASSET_EXT_RE.test(t);
}

/**
 * 判断是否为小驼峰单 token 指令名（onClickSound、isPause、questNew 类）。
 * 与 isPascalCaseCommand 对称：小写开头、含小写→大写跳变、无空白、长度 ≥4。
 * 已知误判面：iPhone/eBay 类品牌单字条目（游戏文本中单字条目出现品牌名概率极低，接受）。
 */
export function isCamelCaseCommand(text: string): boolean {
  const t = text.trim();
  if (t.length < 4 || /\s/.test(t)) return false;
  if (!/^[a-z][A-Za-z0-9_]*$/.test(t)) return false;
  return /[a-z][A-Z]/.test(t);
}

/**
 * 判断是否为引号碎片（JS/CSS/列表文件抽出的截断串）。
 * 命中：双引号奇数且以 `"` 开头或结尾（`"KatelynFace_2`、`10px "`）；
 * 单引号开头且单引号奇数、非 CJK 文本（`'RSCinzel',`、`' OUTPUT`）。
 * 正常成句引语（双引号成对、收尾标点+多词）与中文引语开头不命中。
 */
export function isQuoteFragmentText(text: string): boolean {
  const t = text.trim();
  if (!t || t.length > 120) return false;
  const dq = (t.match(/"/g) ?? []).length;
  if (dq % 2 === 1 && (t.startsWith('"') || t.endsWith('"'))) {
    const words = t.match(/[A-Za-z]+/g) ?? [];
    if (words.length >= 6 && /[.!?]\s*$/.test(t)) return false;
    return true;
  }
  const sq = (t.match(/'/g) ?? []).length;
  if (t.startsWith("'") && (sq % 2 === 1 || t.endsWith("',"))) {
    if (/[\u3400-\u9fff]/.test(t)) return false;
    const words = t.match(/[A-Za-z]+/g) ?? [];
    if (words.length >= 6 && /[.!?]\s*$/.test(t)) return false;
    return true;
  }
  return false;
}

const SINGLE_WORD_UTTERANCES = new Set(['Hello', 'Thanks', 'Please', 'Sorry', 'Wait', 'Stop', 'Look', 'Come']);

/**
 * 判断是否为单个大写开头词（Frame、Patch 类标签/专名整行，长度 ≥4）；常见应答/感叹词除外。
 */
export function isSingleCapitalWordText(text: string): boolean {
  const t = text.trim();
  if (!/^[A-Z][a-z]{3,}$/.test(t)) return false;
  return !SINGLE_WORD_UTTERANCES.has(t);
}

/**
 * 判断是否为「无可译形态」文本（译文等于原文时可豁免 translated 拒收、结算保留原文）：
 * 剥离标签/宏/控制码后——字母为空（纯符号/数字串）、小写字母占比 <0.45（全大写拟声、驼峰专名）、
 * 存在重复 ≥3 次的词（Test!Test!…）、或全部词元均为标识符形态（含下划线/数字/≥2 大写）。
 * 正常英文句子（小写占比约 0.8、词元基本不重复）不命中。
 */
export function isUntranslatableShape(text: string): boolean {
  const stripped = String(text ?? '')
    .replace(/<<[^>]*>>/g, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\\./g, ' ')
    .replace(/\[[^\]]*\]/g, ' ');
  const alpha = stripped.match(/[A-Za-z]/g) ?? [];
  if (alpha.length === 0) return true;
  const lower = stripped.match(/[a-z]/g) ?? [];
  if (lower.length / alpha.length < 0.45) return true;
  const tokens = stripped.toLowerCase().match(/[a-z0-9']+/g) ?? [];
  const seen = new Map<string, number>();
  for (const tok of tokens) {
    const n = (seen.get(tok) ?? 0) + 1;
    if (n >= 3) return true;
    seen.set(tok, n);
  }
  const origTokens = stripped.match(/[A-Za-z0-9_']+/g) ?? [];
  if (origTokens.length > 0 && origTokens.every((tok) => /_/.test(tok) || /\d/.test(tok) || (tok.match(/[A-Z]/g) ?? []).length >= 2)) return true;
  return false;
}

export function processSpecialText(text: string): SpecialTextResult {
  const normalized = normalizeText(text);
  if (normalized.length === 0) return { normalized, skipped: true, reason: 'empty' };
  if (isPureCodeText(normalized) || isPureSymbolText(normalized)) return { normalized, skipped: true, reason: 'code' };
  if (isVariableRefText(normalized)) return { normalized, skipped: true, reason: 'code' };
  if (isCallExpressionCodeText(normalized) || isControlSequenceLineText(normalized) || isColonNumberCodeText(normalized) || isQuoteFragmentText(normalized)) return { normalized, skipped: true, reason: 'code' };
  if (isNoTranslationText(normalized) || isHexColorText(normalized)) return { normalized, skipped: true, reason: 'no-translation' };
  if (isIdTokenText(normalized) || isResourcePathText(normalized) || isFilenameText(normalized)) return { normalized, skipped: true, reason: 'id' };
  if (isPascalCaseCommand(normalized) || isCamelCaseCommand(normalized) || isSingleCapitalWordText(normalized)) return { normalized, skipped: true, reason: 'command' };
  if (isNotetagLineText(normalized)) return { normalized, skipped: true, reason: 'command' };
  return { normalized, skipped: false };
}
