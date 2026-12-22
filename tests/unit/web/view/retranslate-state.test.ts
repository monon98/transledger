import { describe, expect, it } from 'vitest';
import {
  clampPage,
  interpretRetranslateResponse,
  parseRetranslatePage,
} from '../../../../web/src/view/retranslate-state';

function validPage(): Record<string, unknown> {
  return {
    total: 3,
    page: 1,
    pageSize: 3,
    stateCounts: { retranslated: 2, needs_retranslate: 1 },
    entries: [
      {
        idx: 8,
        state: 'retranslated',
        source: 'Good night',
        currentTarget: 'Good night',
        backupTarget: null,
        versions: [{ id: 11, target: '晚安', node_id: 'node-a', selected: 0 }],
      },
      { idx: 2, state: 'needs_retranslate', source: 'Hello', currentTarget: '你好', versions: [] },
      { idx: 99, state: 'kept_original', source: 'ignored', versions: [] },
    ],
  };
}

describe('重译管理分页响应解析', () => {
  it('校验分组统计并解析服务器分页词条与版本字段', () => {
    const page = parseRetranslatePage(validPage());
    expect(page.total).toBe(3);
    expect(page.selectionCount).toBe(2);
    expect(page.retranslateCount).toBe(1);
    expect(page.pageSize).toBe(3);
    expect(page.entries.map((e) => e.idx)).toEqual([8, 2]);
    expect(page.entries[0].backupTarget).toBe('');
    expect(page.entries[0].versions[0]).toMatchObject({ id: '11', target: '晚安', node_id: 'node-a' });
  });

  it('拒绝总数与分组不一致、负数统计和无效序号', () => {
    const mismatch = validPage();
    mismatch.total = 4;
    expect(() => parseRetranslatePage(mismatch)).toThrow('总数与分组统计不一致');
    const negative = validPage();
    negative.stateCounts = { retranslated: -1, needs_retranslate: 4 };
    negative.total = 3;
    expect(() => parseRetranslatePage(negative)).toThrow('待选择数量数据无效');
    const badIdx = validPage();
    (badIdx.entries as Array<Record<string, unknown>>)[0].idx = 'not-a-number';
    expect(() => parseRetranslatePage(badIdx)).toThrow('缺少序号');
  });

  it('拒绝缺失 stateCounts 或 entries 的旧形状，避免分页统计失真', () => {
    expect(() => parseRetranslatePage({ entries: [], total: 0, page: 1, pageSize: 10 })).toThrow('缺少分页或分组统计');
    expect(() => parseRetranslatePage(null)).toThrow('无法识别');
  });
});

describe('重译操作业务结果解释', () => {
  it('HTTP 2xx 中的 ok:false/error 不能被当作成功', () => {
    expect(interpretRetranslateResponse('select-version', { ok: false, error: 'version not found' })).toMatchObject({
      ok: false,
      code: 'version not found',
    });
    const bareError = interpretRetranslateResponse('keep-original', { error: 'not found', message: '不存在' });
    expect(bareError).toMatchObject({ ok: false, code: 'not found', message: '不存在' });
  });

  it('缺少明确成功标记的响应按失败处理', () => {
    expect(interpretRetranslateResponse('select-version', {})).toMatchObject({ ok: false, code: 'invalid-response' });
    expect(interpretRetranslateResponse('mark-retranslate', null)).toMatchObject({ ok: false, code: 'invalid-response' });
    expect(interpretRetranslateResponse('run-task', { message: 'started' })).toMatchObject({ ok: false, code: 'invalid-response' });
  });

  it('区分有效操作、changed:0 无变化和保留原文备份状态', () => {
    expect(interpretRetranslateResponse('select-version', { ok: true, nodeId: 'n1', backupSaved: false })).toMatchObject({ ok: true, noop: false });
    expect(interpretRetranslateResponse('mark-retranslate', { ok: true, changed: 0 })).toMatchObject({ ok: true, noop: true, changed: 0 });
    expect(interpretRetranslateResponse('keep-original', {
      ok: true,
      keepOriginal: true,
      skipped: false,
      backupSaved: true,
      backupTarget: '候选二',
    })).toMatchObject({ ok: true, noop: false, backupSaved: true, backupTarget: '候选二' });
    expect(interpretRetranslateResponse('keep-original', { ok: true, skipped: true, backupSaved: false })).toMatchObject({ ok: true, noop: true, backupSaved: false });
    expect(interpretRetranslateResponse('run-task', { ok: true, id: 'T' })).toMatchObject({ ok: true });
    expect(interpretRetranslateResponse('run-task', { started: true })).toMatchObject({ ok: true });
  });
});

describe('页码夹紧', () => {
  it('末页数据减少后回到合法页，不产生空表且保留合法页码', () => {
    expect(clampPage(2, 10, 10)).toEqual({ page: 1, pages: 1 });
    expect(clampPage(2, 5, 10)).toEqual({ page: 1, pages: 1 });
    expect(clampPage(2, 11, 10)).toEqual({ page: 2, pages: 2 });
    expect(clampPage(2, 21, 10)).toEqual({ page: 2, pages: 3 });
    expect(clampPage(99, 21, 10)).toEqual({ page: 3, pages: 3 });
    expect(clampPage(0, 0, 10)).toEqual({ page: 1, pages: 1 });
  });
});
