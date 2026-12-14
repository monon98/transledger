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
    retranslated: '已重译',
    no_translation: '无需翻译',
    kept_original: '保留原文',
    gate_failed: '门禁未过',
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
  if (s.startsWith('node_error') || low.includes('node_error')) return '节点报错';
  if (s.startsWith('rejected') || low.includes('rejected')) return '拒绝翻译';
  if (s.startsWith('rate_limited') || low.includes('rate limit') || low.includes('too many')) return '限流';
  if (s.startsWith('quota_exhausted') || low.includes('quota')) return '配额耗尽';
  if (s.startsWith('invalid_result') || low.includes('invalid_result')) return '无效结果';
  if (s.startsWith('unknown')) return '未知错误';
  return s.length > 40 ? s.slice(0, 40) + '…' : s;
}

/**
 * 审校页显示状态直读 ledger.state（后端唯一状态来源，前端不再推导）。
 * state 枚举: untranslated | translated | needs_retranslate | retranslated | no_translation | kept_original | gate_failed | failed
 * 缺失/非法 state 按未翻译兜底展示（迁移后不应发生）。
 */
function reviewStatusOf(r: Record<string, unknown>) {
  const state = String(r.state || '').toLowerCase();
  const valid = ['untranslated', 'translated', 'needs_retranslate', 'retranslated', 'no_translation', 'kept_original', 'gate_failed', 'failed'];
  return valid.includes(state) ? state : 'untranslated';
}

function reviewStatusZh(status: unknown) {
  const m = {
    untranslated: '未翻译',
    needs_retranslate: '需重译',
    retranslated: '已重译',
    failed: '翻译失败',
    translated: '翻译完成',
    no_translation: '无需翻译',
    kept_original: '保留原文',
    gate_failed: '门禁未过',
  };
  return (m as Record<string, string>)[String(status)] || status;
}

function statusBadge(status: unknown, text: unknown) {
  const s = String(status || 'unknown');
  const label = text || reviewStatusZh(s) || statusZh(s) || s;
  return '<span class="status-badge status-' + esc(s) + '">' + esc(label) + '</span>';
}

export { esc, formatBytes, epStatus, todayStr, statusZh, importStageZh, failureTypeZh, reviewStatusOf, reviewStatusZh, statusBadge };
