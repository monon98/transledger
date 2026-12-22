import { describe, expect, it } from 'vitest';
import {
  formatGlossaryJobStatus,
  glossaryErrorMessage,
  glossaryResponseError,
  glossaryScopeLabel,
  glossaryScopeParam,
  glossaryScopePayload,
  isGlossaryJobTerminal,
  parseGlossaryListResponse,
} from '../../../../web/src/view/glossary-state';

describe('glossary scope helpers', () => {
  it('把全局别名归一为空范围，同时保留任务 ID', () => {
    expect(glossaryScopeParam('global')).toBe('');
    expect(glossaryScopeParam('all')).toBe('');
    expect(glossaryScopeParam('  ')).toBe('');
    expect(glossaryScopeParam('task-a')).toBe('task-a');
    expect(glossaryScopePayload(' task-a ')).toEqual({ taskId: 'task-a' });
    expect(glossaryScopePayload('global')).toEqual({});
  });

  it('范围说明优先使用任务名称，无名称时退回任务 ID', () => {
    const tasks = [{ id: 'task-a', name: '产品手册' }, { id: 'task-b', name: '  ' }];
    expect(glossaryScopeLabel('all', tasks)).toBe('全局范围');
    expect(glossaryScopeLabel('task-a', tasks)).toBe('任务 task-a（产品手册）');
    expect(glossaryScopeLabel('task-b', tasks)).toBe('任务 task-b');
    expect(glossaryScopeLabel('missing')).toBe('任务 missing');
  });
});

describe('glossary list response parsing', () => {
  it('区分合法空列表与响应结构错误，并夹紧请求页', () => {
    expect(parseGlossaryListResponse({ rows: [], total: 0, page: 9, pageSize: 20 }, 9, 20)).toEqual({
      ok: true,
      data: { rows: [], total: 0, page: 1, pageSize: 20, totalPages: 1 },
    });
    expect(parseGlossaryListResponse({ rows: [{ term: 'A' }], total: 41 }, 3, 20)).toEqual({
      ok: true,
      data: { rows: [{ term: 'A' }], total: 41, page: 3, pageSize: 20, totalPages: 3 },
    });
    expect(parseGlossaryListResponse(null, 1, 20)).toEqual({ ok: false, error: '术语列表响应格式无效' });
    expect(parseGlossaryListResponse([], 1, 20)).toEqual({ ok: false, error: '术语列表响应格式无效' });
    expect(parseGlossaryListResponse({ rows: {} }, 1, 20)).toEqual({ ok: false, error: '术语列表缺少 rows 数组' });
    expect(parseGlossaryListResponse({ rows: [], total: 'bad' }, 1, 20)).toEqual({ ok: false, error: '术语列表 total 无效' });
    expect(parseGlossaryListResponse({ rows: [], total: -1 }, 1, 20)).toEqual({ ok: false, error: '术语列表 total 无效' });
    expect(parseGlossaryListResponse({ rows: [], total: 1.5 }, 1, 20)).toEqual({ ok: false, error: '术语列表 total 无效' });
  });

  it('响应缺少 pageSize 时使用页面期望值，非法请求页不会产生 NaN/0', () => {
    expect(parseGlossaryListResponse({ rows: [], total: 21 }, Number.NaN, 10)).toEqual({
      ok: true,
      data: { rows: [], total: 21, page: 1, pageSize: 10, totalPages: 3 },
    });
    expect(parseGlossaryListResponse({ rows: [], total: 21 }, -3, 10)).toEqual({
      ok: true,
      data: { rows: [], total: 21, page: 1, pageSize: 10, totalPages: 3 },
    });
  });

  it('识别 HTTP 200 的业务错误，并保留后端可读文案', () => {
    expect(glossaryResponseError({ ok: false, error: 'not-found', message: '术语不存在' })).toBe('术语不存在');
    expect(glossaryResponseError({ ok: false, error: 'not-found' })).toBe('not-found');
    expect(glossaryResponseError({ ok: false }, '删除失败')).toBe('删除失败');
    expect(glossaryResponseError({ ok: true }, '删除失败')).toBe('');
    expect(glossaryResponseError(null, '删除失败')).toBe('');
    expect(glossaryErrorMessage(new Error('网络断开'))).toBe('网络断开');
    expect(glossaryErrorMessage('超时')).toBe('超时');
    expect(glossaryErrorMessage(null)).toBe('未知错误');
  });
});

describe('glossary background job formatting', () => {
  it('运行中/完成/取消均可稳定判断终态并显示范围与计数', () => {
    expect(isGlossaryJobTerminal(null)).toBe(false);
    expect(isGlossaryJobTerminal({ status: 'running' })).toBe(false);
    expect(isGlossaryJobTerminal({ status: 'done' })).toBe(true);
    expect(isGlossaryJobTerminal({ status: 'failed' })).toBe(true);
    const running = formatGlossaryJobStatus('一键翻译', { status: 'running', total: 8, processed: 3, okCount: 3, failCount: 0, currentTerm: 'Alpha' }, '全局范围');
    expect(running.text).toContain('全局范围');
    expect(running.text).toContain('3/8');
    expect(running.text).toContain('当前：Alpha');
    const done = formatGlossaryJobStatus('补译', { status: 'done', total: 2, processed: 2, okCount: 2, failCount: 0, reset: 4, skippedManual: 1 }, '全局范围');
    expect(done.text).toContain('完成');
    expect(done.text).toContain('联动设为需重译 4');
    expect(done.text).toContain('跳过人工词条 1');
    const cancelled = formatGlossaryJobStatus('补译', { status: 'cancelled', total: 4, processed: 1, okCount: 1, failCount: 0 }, '全局范围');
    expect(cancelled.text).toContain('已取消');
    expect(cancelled.text).toContain('1/4');
  });

  it('部分失败与任务失败暴露失败明细，并截断过长错误', () => {
    const long = '错'.repeat(140);
    const partial = formatGlossaryJobStatus('一键翻译', {
      status: 'done', total: 5, processed: 5, okCount: 1, failCount: 4,
      failures: [
        { term: 'A', error: '受保护' },
        { term: 'B', error: long },
        { term: 'C', error: '已删除' },
        { term: 'D', error: '第四条不在摘要中' },
      ],
    }, '全局范围');
    expect(partial.text).toContain('部分失败');
    expect(partial.failures).toHaveLength(3);
    expect(partial.failures[1]).toContain('…');
    expect(partial.text).toContain('其余 1 条失败');
    expect(partial.text).not.toContain('第四条不在摘要中');
    const failed = formatGlossaryJobStatus('补译', { status: 'failed', total: 2, processed: 1, okCount: 0, failCount: 1, error: '节点不可用' });
    expect(failed.text).toContain('失败');
    expect(failed.text).toContain('节点不可用');
    expect(failed.text).toContain('1/2');
  });
});
