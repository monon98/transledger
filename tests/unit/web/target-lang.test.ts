import { describe, it, expect, beforeEach, vi } from 'vitest';

function stubSelect(initialValue = '') {
  const select = { options: [] as unknown[], innerHTML: '', value: initialValue };
  vi.stubGlobal('document', { getElementById: (id: string) => (id === 'targetLangSelect' ? select : null) });
  return select;
}

describe('Web 默认目标语言选择（target-lang.ts）', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.unstubAllGlobals();
  });

  it('初始化下拉框时使用完整白名单并回退默认中文', async () => {
    const select = stubSelect();
    const lang = await import('../../../web/src/target-lang.js');
    lang.initTargetLangSelect();
    expect(select.innerHTML).toContain('<option value="zh-CN">简体中文（zh-CN）</option>');
    expect(select.innerHTML).toContain('<option value="ja">日本語（ja）</option>');
    expect(select.innerHTML).toContain('<option value="hi">हिन्दी（hi）</option>');
    expect(select.value).toBe('zh-CN');
  });

  it('setTargetLangSelect 回写服务端值，忽略未知值并回退默认中文', async () => {
    const select = stubSelect();
    const lang = await import('../../../web/src/target-lang.js');
    expect(lang.setTargetLangSelect('JA')).toBe('ja');
    expect(select.value).toBe('ja');
    expect(lang.currentTargetLang()).toBe('ja');
    expect(lang.setTargetLangSelect('xx-XX')).toBe('zh-CN');
    expect(select.value).toBe('zh-CN');
  });

  it('currentTargetLang 优先使用页面选择框；不存在或值非法时回退 zh-CN', async () => {
    const select = stubSelect('ko');
    const lang = await import('../../../web/src/target-lang.js');
    expect(lang.currentTargetLang()).toBe('ko');
    select.value = 'bad';
    expect(lang.currentTargetLang()).toBe('zh-CN');
    vi.stubGlobal('document', { getElementById: () => null });
    expect(lang.currentTargetLang()).toBe('zh-CN');
  });
});
