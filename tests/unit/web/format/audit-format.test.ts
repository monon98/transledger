import { describe, it, expect } from 'vitest';
import {
  auditActionInfo, auditActorInfo, auditResultInfo,
  auditDateRange, auditDayKey, auditDayLabel,
  buildAuditQuery, EMPTY_AUDIT_FILTERS,
  formatAuditMetaValue, formatAuditRelative, formatAuditTimestamp, formatUtcOffset,
  parseAuditMeta, summarizeAuditMeta,
} from '../../../../web/src/format/audit-format.js';

describe('审计记录基础映射', () => {
  it('操作者：人工、系统（含旧记录空值）与未知值', () => {
    expect(auditActorInfo('user')).toMatchObject({ label: '人工', kind: 'user', mapped: true });
    expect(auditActorInfo('system')).toMatchObject({ label: '系统', kind: 'system', mapped: true });
    expect(auditActorInfo('')).toMatchObject({ label: '系统', kind: 'system', mapped: true });
    expect(auditActorInfo(null)).toMatchObject({ label: '系统', kind: 'system', mapped: true });
    expect(auditActorInfo('mystery-bot')).toMatchObject({ label: 'mystery-bot', kind: 'other', mapped: false });
  });

  it('动作：已登记动作中文显示并保留原始代码，未知动作原样显示', () => {
    expect(auditActionInfo('ledger.restore-backup')).toMatchObject({ label: '找回旧译文', raw: 'ledger.restore-backup', mapped: true });
    expect(auditActionInfo('glossary.translate')).toMatchObject({ label: '按术语标记需重译', raw: 'glossary.translate', mapped: true });
    expect(auditActionInfo('endpoint_removed_ping_failed')).toMatchObject({ label: '移除失效代理端点', mapped: true });
    expect(auditActionInfo('custom.action')).toMatchObject({ label: 'custom.action', raw: 'custom.action', mapped: false });
    expect(auditActionInfo('')).toMatchObject({ mapped: false, label: '（未记录动作）' });
  });

  it('结果：已知结果映射到文案与色调，未知结果保留原值', () => {
    expect(auditResultInfo('ok')).toMatchObject({ label: '成功', tone: 'ok', mapped: true });
    expect(auditResultInfo('done')).toMatchObject({ label: '完成', tone: 'ok', mapped: true });
    expect(auditResultInfo('failed')).toMatchObject({ label: '失败', tone: 'fail', mapped: true });
    expect(auditResultInfo('removed')).toMatchObject({ label: '已移除', tone: 'warn', mapped: true });
    expect(auditResultInfo('weird')).toMatchObject({ label: 'weird', tone: 'unknown', mapped: false });
    expect(auditResultInfo('')).toMatchObject({ label: '未记录', tone: 'muted', mapped: false });
  });
});

describe('审计备注解析与格式化', () => {
  it('空值、空对象和空数组视为无备注', () => {
    for (const raw of [null, undefined, '', '  ', 'null', '{}', '[]']) {
      expect(parseAuditMeta(raw)).toMatchObject({ state: 'empty', entries: [] });
    }
  });

  it('非法 JSON 与标量/数组回退原始文本并给出提示', () => {
    const bad = parseAuditMeta('{oops');
    expect(bad.state).toBe('invalid');
    expect(bad.rawText).toBe('{oops');
    expect(bad.warning).toContain('不是合法 JSON');
    expect(parseAuditMeta('[1,2]')).toMatchObject({ state: 'nonobject', rawText: '[1,2]' });
    expect(parseAuditMeta('"plain"')).toMatchObject({ state: 'nonobject', rawText: '"plain"' });
  });

  it('枚举、布尔、时间与空值转为中文可读值', () => {
    expect(formatAuditMetaValue('state', 'needs_retranslate')).toBe('需重译');
    expect(formatAuditMetaValue('state', 'retranslated')).toBe('待选择');
    expect(formatAuditMetaValue('source', 'system')).toBe('系统');
    expect(formatAuditMetaValue('targetSource', 'manual')).toBe('人工');
    expect(formatAuditMetaValue('includeManual', true)).toBe('是');
    expect(formatAuditMetaValue('backup', false)).toBe('否');
    expect(formatAuditMetaValue('error', '')).toBe('（空）');
    expect(formatAuditMetaValue('error', null)).toBe('（未提供）');
    const at = new Date(2026, 0, 2, 3, 4, 5, 6).getTime();
    expect(formatAuditMetaValue('lastRefreshAt', at)).toMatch(/^2026-01-02 03:04:05\.006$/);
  });

  it('嵌套对象递归展开为中文标签，未知键保留原键名', () => {
    const view = parseAuditMeta(JSON.stringify({
      total: 3,
      validation: {
        passed: 2,
        byReason: { term: 1, qa: 0 },
        byCheck: { 'term-gate': 2, 'contains-fixed-Mar': 1 },
        extraKey: 'x',
      },
    }));
    expect(view.state).toBe('ok');
    if (view.state !== 'ok') return;
    expect(view.entries.map((e) => e.label)).toEqual(['总数', '自动校验汇总']);
    expect(view.entries[1]?.value).toBe('通过数：2\n按原因统计：\n  术语原因：1\n  质量原因：0\n按检查项统计：\n  术语门禁未过：2\n  固定术语「Mar」未保留：1\nextraKey：x');
  });

  it('行内摘要优先显示旧值到新值，非法 JSON 提示展开查看', () => {
    const raw = JSON.stringify({ prevTarget: '旧译文', newTarget: '新译文', state: 'translated', nodeId: 'n1' });
    expect(summarizeAuditMeta(raw)).toBe('旧译文 → 新译文 · 状态：翻译完成');
    expect(summarizeAuditMeta('{bad')).toBe('备注 JSON 解析失败，展开查看原始内容');
    expect(summarizeAuditMeta('[1]')).toBe('非对象备注，展开查看原始内容');
    expect(summarizeAuditMeta('{}')).toBe('');
    expect(summarizeAuditMeta(JSON.stringify({ lastError: 'timeout', failCount: 4, status: 'failed' }))).toContain('连续失败次数：4');
  });
});

describe('审计筛选、分页查询与时间格式', () => {
  it('列表查询携带筛选、分页，导出忽略分页', () => {
    const filters = {
      ...EMPTY_AUDIT_FILTERS,
      q: '  术语  ',
      taskId: ' task-1 ',
      actor: 'user',
      action: 'glossary.translate',
      result: 'ok',
      fromDate: '2026-01-02',
      toDate: '2026-01-02',
    };
    const list = buildAuditQuery(filters, { limit: 50, offset: 100 });
    expect(list.ok).toBe(true);
    if (!list.ok) return;
    const params = new URLSearchParams(list.query);
    expect(params.get('q')).toBe('术语');
    expect(params.get('taskId')).toBe('task-1');
    expect(params.get('actor')).toBe('user');
    expect(params.get('action')).toBe('glossary.translate');
    expect(params.get('result')).toBe('ok');
    expect(params.get('limit')).toBe('50');
    expect(params.get('offset')).toBe('100');
    const from = new Date(2026, 0, 2).getTime();
    const to = new Date(2026, 0, 3).getTime();
    expect(params.get('from')).toBe(String(from));
    expect(params.get('to')).toBe(String(to));

    const exportQuery = buildAuditQuery(filters, { includePaging: false });
    expect(exportQuery.ok).toBe(true);
    if (exportQuery.ok) {
      const exportParams = new URLSearchParams(exportQuery.query);
      expect(exportParams.has('limit')).toBe(false);
      expect(exportParams.has('offset')).toBe(false);
      expect(exportParams.get('actor')).toBe('user');
    }
  });

  it('超长文本按后端上限裁剪，空筛选生成空查询', () => {
    expect(buildAuditQuery(EMPTY_AUDIT_FILTERS)).toEqual({ ok: true, query: 'limit=20&offset=0' });
    const long = buildAuditQuery({ ...EMPTY_AUDIT_FILTERS, q: 'x'.repeat(250), taskId: 't'.repeat(140) });
    expect(long.ok).toBe(true);
    if (long.ok) {
      const params = new URLSearchParams(long.query);
      expect(params.get('q')?.length).toBe(200);
      expect(params.get('taskId')?.length).toBe(128);
    }
  });

  it('日期范围校验：非法日期和起止倒置返回错误', () => {
    expect(auditDateRange('2026-01-02', '2026-01-01')).toEqual({ ok: false, error: '开始日期不能晚于结束日期' });
    expect(auditDateRange('2026-02-30', '')).toEqual({ ok: false, error: '开始日期格式不正确' });
    expect(auditDateRange('bad', '')).toEqual({ ok: false, error: '开始日期格式不正确' });
    expect(auditDateRange('2026-01-01', 'not-a-date')).toEqual({ ok: false, error: '结束日期格式不正确' });
    expect(auditDateRange('2026-01-01', '2026-01-01').ok).toBe(true);
    expect(buildAuditQuery({ ...EMPTY_AUDIT_FILTERS, fromDate: '2026-01-02', toDate: '2026-01-01' }).ok).toBe(false);
  });

  it('时间戳、相对时间、时区偏移和按本地自然日分组', () => {
    const ts = new Date(2026, 0, 2, 9, 8, 7, 5).getTime();
    expect(formatAuditTimestamp(ts)).toMatch(/^2026-01-02 09:08:07\.005$/);
    expect(formatAuditRelative(ts, ts + 30_000)).toBe('刚刚');
    expect(formatAuditRelative(ts, ts + 5 * 60_000)).toBe('5 分钟前');
    expect(formatAuditRelative(ts, ts + 3 * 3_600_000)).toBe('3 小时前');
    expect(formatAuditRelative(ts, ts + 2 * 86_400_000)).toBe('2 天前');
    expect(formatUtcOffset(new Date(2026, 0, 1, 12, 0, 0))).toMatch(/^UTC[+-]\d{2}:\d{2}$/);
    expect(auditDayKey(ts)).toBe('2026-01-02');
    expect(auditDayLabel(ts)).toBe('2026-01-02 星期五');
    const late = new Date(2026, 0, 2, 23, 59, 59).getTime();
    expect(auditDayKey(late)).toBe('2026-01-02');
  });
});
