function esc(v: unknown) {
  return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function formatBytes(n: unknown) {
  const v = Number(n);
  if (!Number.isFinite(v) || v < 0) return '-';
  if (v < 1024) return v + ' B';
  if (v < 1024 * 1024) return (v / 1024).toFixed(1) + ' KB';
  return (v / (1024 * 1024)).toFixed(2) + ' MB';
}

function epStatus(e: Record<string, unknown>) {
  if (e.healthy && ((e.priority as number) ?? 0) >= 60) return '健康';
  if (((e.priority as number) ?? 0) > 0) return '降级';
  return '失效';
}

function todayStr() {
  const d = new Date();
  const pad = (x: number) => String(x).padStart(2, '0');
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
}

function statusZh(s: unknown) {
  const m = {
    pending: '待翻译',
    running: '翻译中',
    paused: '已暂停',
    done: '已完成',
    cancelled: '已取消',
    failed: '失败',
    pending_delete: '待删除',
    deleted: '已删除',
    importing: '导入中',
    untranslated: '未翻译',
    translated: '翻译完成',
    needs_retranslate: '需重译',
    retranslated: '待选择',
    no_translation: '无需翻译',
    kept_original: '保留原文',
  };
  return (m as Record<string, string>)[String(s)] || s;
}

function importStageZh(stage: unknown) {
  const m = {
    started: '已创建',
    terms: '术语分析',
    ledger: '写入账本',
    file: '写入文件',
    validate: '质量校验',
    imported: '导入完成',
    'import-error': '导入失败',
  };
  return (m as Record<string, string>)[String(stage)] || stage || '-';
}

function failureTypeZh(err: unknown) {
  const s = String(err || '');
  const low = s.toLowerCase();
  if (s.startsWith('node_error') || low.includes('node_error')) return '翻译节点报错';
  if (s.startsWith('rejected') || low.includes('rejected')) return '拒绝翻译';
  if (s.startsWith('rate_limited') || low.includes('rate limit') || low.includes('too many')) return '限流';
  if (s.startsWith('quota_exhausted') || low.includes('quota')) return '配额耗尽';
  if (s.startsWith('invalid_result') || low.includes('invalid_result')) return '无效结果';
  if (s.startsWith('unknown')) return '未知错误';
  return s.length > 40 ? s.slice(0, 40) + '…' : s;
}

const CHECK_NAME_ZH: Record<string, string> = {
  'term-gate': '术语门禁未过',
  'term-placeholder': '术语占位符缺失',
  'translated': '译文未完成',
  'english-residue': '残留英文过多',
  'non-empty-target': '译文为空',
  'placeholder-count': '占位符数量不一致',
  'length-ratio': '译文长度异常',
  'special-char-runs': '特殊字符不一致',
  'tag-sequence': '标签序列不一致',
  '&/underscore-words': '以 & 或下划线开头的单词数量不一致',
};

function checkNameZh(name: unknown): string {
  const key = String(name ?? '').trim();
  if (!key) return '';
  if (CHECK_NAME_ZH[key]) return CHECK_NAME_ZH[key];
  if (key.startsWith('contains-fixed-')) return '固定术语「' + key.slice('contains-fixed-'.length) + '」未保留';
  if (key.startsWith('no-untranslated-')) return '残留未翻译标记「' + key.slice('no-untranslated-'.length) + '」';
  return '其他校验项';
}

function formatCheckCounts(byCheck: unknown): string {
  if (!byCheck || typeof byCheck !== 'object') return '';
  return Object.entries(byCheck as Record<string, unknown>)
    .filter(([, n]) => Number(n) > 0)
    .map(([key, n]) => checkNameZh(key) + ' ' + Number(n) + ' 次')
    .filter((part) => !part.startsWith(' '))
    .join('、');
}

function formatCheckErrorList(raw: unknown): string {
  const counts = new Map<string, number>();
  for (const part of String(raw ?? '').split(',')) {
    const label = checkNameZh(part);
    if (label) counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return [...counts.entries()].map(([label, n]) => n > 1 ? label + ' ' + n + ' 次' : label).join('、');
}

/**
 * 审校页显示状态直读 ledger.state（后端唯一状态来源，前端不再推导）。
 * state 枚举: untranslated | translated | needs_retranslate | retranslated | no_translation | kept_original | failed
 * 缺失/非法 state 按未翻译兜底展示（迁移后不应发生）。
 */
function reviewStatusOf(r: Record<string, unknown>) {
  const state = String(r.state || '').toLowerCase();
  const valid = ['untranslated', 'translated', 'needs_retranslate', 'retranslated', 'no_translation', 'kept_original', 'failed'];
  return valid.includes(state) ? state : 'untranslated';
}

function reviewStatusZh(status: unknown) {
  const m = {
    untranslated: '未翻译',
    needs_retranslate: '需重译',
    retranslated: '待选择',
    failed: '翻译失败',
    translated: '翻译完成',
    no_translation: '无需翻译',
    kept_original: '保留原文',
  };
  return (m as Record<string, string>)[String(status)] || status;
}

function statusBadge(status: unknown, text: unknown) {
  const s = String(status || 'unknown');
  const label = text || reviewStatusZh(s) || statusZh(s) || s;
  return '<span class="status-badge status-' + esc(s) + '">' + esc(label) + '</span>';
}

interface DiffPart { type: 'eq' | 'del' | 'ins'; text: string }

/** 词元级 LCS 差异：英文词/空白成元、CJK 与符号逐字成元；超大文本退化整串替换。 */
function diffTokens(aText: string, bText: string): DiffPart[] {
  const tok = (t: string): string[] => t.match(/[A-Za-z0-9_]+|\s+|./gs) ?? [];
  const a = tok(aText);
  const b = tok(bText);
  if (a.length * b.length > 250000) {
    const parts: DiffPart[] = [];
    if (aText) parts.push({ type: 'del', text: aText });
    if (bText) parts.push({ type: 'ins', text: bText });
    return parts;
  }
  const n = a.length;
  const m = b.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const parts: DiffPart[] = [];
  const push = (type: DiffPart['type'], text: string): void => { const last = parts[parts.length - 1]; if (last && last.type === type) last.text += text; else parts.push({ type, text }); };
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { push('eq', a[i]); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { push('del', a[i]); i++; }
    else { push('ins', b[j]); j++; }
  }
  while (i < n) { push('del', a[i]); i++; }
  while (j < m) { push('ins', b[j]); j++; }
  return parts;
}

export { esc, formatBytes, epStatus, todayStr, statusZh, importStageZh, failureTypeZh, checkNameZh, formatCheckCounts, formatCheckErrorList, reviewStatusOf, reviewStatusZh, statusBadge, diffTokens };
