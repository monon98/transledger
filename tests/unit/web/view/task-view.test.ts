import { describe, it, expect } from 'vitest';
import {
  normalizeTaskRows,
  parseTaskSort,
  sortTaskRows,
  taskActionState,
  taskDeleteConfirmText,
  taskDisplayName,
  taskMatchesFilter,
  taskStatusLabel,
  type TaskRecord,
} from '../../../../web/src/view/task-view.js';

const rows: TaskRecord[] = [
  { id: 't-old', name: '旧任务', status: 'done', created_at: 1000 },
  { id: 't-run', display_name: '运行中任务', status: 'running', created_at: 2000 },
  { id: 't-pair', name: '待处理', display_name: '展示标题', status: 'paused', created_at: 3000 },
  { id: 't-new', name: '最新任务', status: 'pending', created_at: 4000 },
  { id: 't-fail', name: '失败任务', status: 'failed' },
  { id: 't-cancel', name: '取消任务', status: 'cancelled', created_at: '1970-01-01T00:00:01Z' },
];

describe('task-view filters and sorting', () => {
  it('deduplicates by id and drops malformed rows', () => {
    const res = normalizeTaskRows([rows[0], null, { id: '' }, rows[0], { id: 't2' }]);
    expect(res.map((t) => t.id)).toEqual(['t-old', 't2']);
  });

  it('matches id, name, display name and Chinese status', () => {
    expect(rows.filter((t) => taskMatchesFilter(t, 't-run', '')).map((t) => t.id)).toEqual(['t-run']);
    expect(rows.filter((t) => taskMatchesFilter(t, '旧任务', '')).map((t) => t.id)).toEqual(['t-old']);
    expect(rows.filter((t) => taskMatchesFilter(t, '展示标题', '')).map((t) => t.id)).toEqual(['t-pair']);
    expect(rows.filter((t) => taskMatchesFilter(t, '翻译中', '')).map((t) => t.id)).toEqual(['t-run']);
    expect(rows.filter((t) => taskMatchesFilter(t, '已暂停', 'paused')).map((t) => t.id)).toEqual(['t-pair']);
    expect(rows.filter((t) => taskMatchesFilter(t, '   ', 'failed')).map((t) => t.id)).toEqual(['t-fail']);
    expect(taskStatusLabel('pending_delete')).toBe('待删除');
    expect(taskDisplayName(rows[2])).toBe('展示标题');
  });

  it('sorts stably by creation time, status priority and name', () => {
    expect(sortTaskRows(rows, 'created-desc').map((t) => t.id)[0]).toBe('t-new');
    expect(sortTaskRows(rows, 'created-asc')[0].id).toBe('t-fail');
    const byStatus = sortTaskRows(rows, 'status');
    expect(byStatus.slice(0, 4).map((t) => t.id)).toEqual(['t-run', 't-pair', 't-new', 't-fail']);
    const named = [{ id: 'b', name: 'Zulu', created_at: 1 }, { id: 'a', name: 'alpha', created_at: 2 }];
    expect(sortTaskRows(named, 'name-asc').map((t) => t.id)).toEqual(['a', 'b']);
    expect(parseTaskSort('bad-value')).toBe('created-desc');
    expect(parseTaskSort('created-asc')).toBe('created-asc');
    expect(rows.map((t) => t.id)).toEqual(['t-old', 't-run', 't-pair', 't-new', 't-fail', 't-cancel']);
  });
});

describe('task-view action availability', () => {
  it.each([
    ['pending', true, false, true, '开始翻译'],
    ['paused', true, false, true, '继续翻译'],
    ['failed', true, false, true, '继续翻译'],
    ['done', true, false, true, '重新翻译'],
    ['running', false, true, false, '开始翻译'],
    ['importing', false, false, true, '开始翻译'],
    ['pending_delete', false, false, false, '开始翻译'],
    ['cancelled', false, false, true, '开始翻译'],
  ] as const)('status %s', (status, canRun, canPause, canDelete, runLabel) => {
    const a = taskActionState({ id: 't', status });
    expect(a.canRun).toBe(canRun);
    expect(a.canPause).toBe(canPause);
    expect(a.canDelete).toBe(canDelete);
    expect(a.runLabel).toBe(runLabel);
    if (status !== 'pending_delete') expect(a.deleteHint).not.toContain('正在等待');
    if (status === 'pending_delete') expect(a.canInspect).toBe(false);
  });

  it('uses accurate deletion wording instead of promising a backup that is not guaranteed', () => {
    expect(taskDeleteConfirmText({ id: 'a', status: 'importing' })).toContain('取消导入');
    expect(taskDeleteConfirmText({ id: 'a', status: 'pending' })).toContain('未开始翻译时立即删除');
    expect(taskDeleteConfirmText({ id: 'a', status: 'failed' })).toContain('先生成下载产物');
    const pendingDelete = taskActionState({ id: 't', status: 'pending_delete' });
    expect(pendingDelete.deleteHint).toContain('等待后台清理');
    expect(taskActionState({ id: 't', status: 'running' }).deleteHint).toContain('先暂停并等待');
  });
});
