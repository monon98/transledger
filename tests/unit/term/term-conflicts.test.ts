import { describe, it, expect } from 'vitest';
import { detectGlossaryConflicts } from '../../../src/domain/term/term-conflicts.js';

describe('detectGlossaryConflicts 术语冲突检测', () => {
  it('无冲突时返回空数组', () => {
    const r = detectGlossaryConflicts([
      { term: 'Riley', kind: 'keep', target: '', task_id: '' },
      { term: 'Riley', kind: 'keep', target: '', task_id: 'task-a' },
      { term: '艾米', kind: 'fixed', target: '艾米', task_id: '' },
      { term: '艾米', kind: 'fixed', target: '艾米', task_id: 'task-a' },
    ]);
    expect(r).toEqual([]);
  });

  it('同术语跨作用域 kind 不一致报 kind 冲突', () => {
    const r = detectGlossaryConflicts([
      { term: 'Sophie', kind: 'keep', target: '', task_id: '' },
      { term: 'Sophie', kind: 'fixed', target: '索菲', task_id: 'task-a' },
    ]);
    expect(r).toHaveLength(1);
    expect(r[0]!.type).toBe('kind');
    expect(r[0]!.terms).toEqual(['Sophie']);
    expect(r[0]!.rows).toHaveLength(2);
    expect(r[0]!.message).toContain('全局=keep');
    expect(r[0]!.message).toContain('task-a=fixed');
  });

  it('同术语 fixed 存在多个非空译文报 target 冲突；空译文不参与冲突', () => {
    const r = detectGlossaryConflicts([
      { term: 'Emi', kind: 'fixed', target: '艾米', task_id: '' },
      { term: 'Emi', kind: 'fixed', target: '惠美', task_id: 'task-a' },
      { term: 'Pending', kind: 'fixed', target: '', task_id: '' },
      { term: 'Pending', kind: 'fixed', target: '待定', task_id: 'task-a' },
    ]);
    expect(r).toHaveLength(1);
    expect(r[0]!.type).toBe('target');
    expect(r[0]!.terms).toEqual(['Emi']);
    expect(r[0]!.message).toContain('艾米');
    expect(r[0]!.message).toContain('惠美');
  });

  it('仅大小写不同的术语报 case 提醒，包含所有变体行', () => {
    const r = detectGlossaryConflicts([
      { term: 'Riley', kind: 'keep', target: '', task_id: '' },
      { term: 'riley', kind: 'keep', target: '', task_id: 'task-a' },
    ]);
    expect(r).toHaveLength(1);
    expect(r[0]!.type).toBe('case');
    expect(r[0]!.terms).toEqual(['Riley', 'riley']);
    expect(r[0]!.message).toContain('大小写');
  });

  it('可同时输出 kind/target/case 并稳定排序（kind→target→case）', () => {
    const r = detectGlossaryConflicts([
      { term: 'Tiff', kind: 'keep', target: '', task_id: '' },
      { term: 'Tiff', kind: 'fixed', target: '蒂芙', task_id: 't1' },
      { term: 'Maria', kind: 'fixed', target: '玛丽亚', task_id: '' },
      { term: 'Maria', kind: 'fixed', target: '玛利亚', task_id: 't1' },
      { term: 'Nora', kind: 'keep', target: '', task_id: '' },
      { term: 'nora', kind: 'keep', target: '', task_id: 't1' },
    ]);
    expect(r.map((c) => c.type)).toEqual(['kind', 'target', 'case']);
  });
});
