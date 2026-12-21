import { describe, it, expect } from 'vitest';
import { buildTermGateIndex, checkTermGate, checkTermGateWithIndex, type TermEntry } from '../../../src/application/term/term-service.js';
import { allowedResidueWordsFromTerms, buildSemanticCheckIndex, semanticChecks, type SemanticCheckOptions } from '../../../src/application/quality/qa-gate.js';
import { buildGlossarySnapshot, sameGlossaryTerms } from '../../../src/application/translation/glossary-snapshot.js';

/** 固定种子 LCG：用例可复现，失败时输出迭代序号与输入便于定位。 */
function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function pickFrom<T>(rng: () => number, arr: readonly T[]): T {
  const idx = Math.min(arr.length - 1, Math.floor(rng() * arr.length));
  return arr[idx] as T;
}

function subset<T>(rng: () => number, arr: readonly T[], maxLen: number): T[] {
  const out: T[] = [];
  const len = Math.floor(rng() * (maxLen + 1));
  for (let i = 0; i < len; i++) out.push(pickFrom(rng, arr));
  return out;
}

describe('term gate index', () => {
  const terms: TermEntry[] = [
    { term: 'API', translation: '接口', kind: 'fixed' },
    { term: 'API v2', translation: '接口 v2', kind: 'fixed' },
    { term: 'C++', translation: 'C++', kind: 'fixed' },
    { term: '(test)', translation: '(测试)', kind: 'fixed' },
    { term: 'a.b', translation: 'a点b', kind: 'fixed' },
    { term: 'New York', translation: '纽约', kind: 'keep' },
    { term: 'New', translation: '新', kind: 'keep' },
    { term: 'keep', translation: '保留', kind: 'fixed' },
    { term: 'KEEP', translation: 'KEEP', kind: 'keep' },
    { term: 'emptyFixed', translation: '', kind: 'fixed' },
    { term: 'API', translation: '被去重的第二条', kind: 'keep' },
  ];

  it('与旧逐条路径在定向样本上完全一致', () => {
    const idx = buildTermGateIndex(terms);
    const cases: Array<[string, string]> = [
      ['使用 API 完成', '使用 接口 完成'],
      ['使用 API 完成', '使用 API 完成'],
      ['使用 API v2', '使用 接口 v2'],
      ['使用 API v2', '使用 接口'],
      ['C++ guide', 'C++ 指南'],
      ['C++ guide', '指南'],
      ['run (test) now', '运行 (测试) 现在'],
      ['run (test) now', '运行 test 现在'],
      ['a.b means', 'a点b 表示'],
      ['a.b means', 'axb 表示'],
      ['Visit New York', '访问 纽约'],
      ['Visit New York', '访问 新 York'],
      ['Visit New York', '访问 新'],
      ['New idea', '新 想法'],
      ['keep this', '保留 这个'],
      ['keep this', 'keep 这个'],
      ['KEEP this', 'KEEP 这个'],
      ['KEEP this', 'keep 这个'],
      ['emptyFixed here', '空 这里'],
      ['keep API', '保留 接口'],
      ['keep API', '保留'],
      ['nothing special', '没有 特别'],
      ['', ''],
      ['API', '接口 API v2 C++ (测试) 纽约 新 保留 KEEP'],
    ];
    for (const [source, target] of cases) {
      expect({ source, target, result: checkTermGateWithIndex(idx, source, target) }).toEqual({
        source, target, result: checkTermGate(source, target, terms),
      });
    }
  });

  it('保持违规顺序且不修改入参', () => {
    const snapshot = terms.map((t) => ({ ...t }));
    const idx = buildTermGateIndex(terms);
    expect(terms).toEqual(snapshot);
    const result = checkTermGateWithIndex(idx, 'API New York keep', '无');
    expect(result).toEqual(checkTermGate('API New York keep', '无', terms));
    expect(result.ok).toBe(false);
    expect(result.violations).toEqual([
      'keep term missing: New York',
      'fixed rendering missing: keep -> 保留',
      'fixed rendering missing: API -> 接口',
    ]);
  });

  it('keep 覆盖同名 fixed；翻译等于原文的 fixed 仍检查；空译文 fixed 跳过', () => {
    const overridden: TermEntry[] = [
      { term: 'API', translation: '接口', kind: 'keep' },
      { term: 'API', translation: '接口X', kind: 'fixed' },
      { term: 'C++', translation: 'C++', kind: 'fixed' },
      { term: 'emptyFixed', translation: '', kind: 'fixed' },
    ];
    const idx = buildTermGateIndex(overridden);
    // keep 语义是保留原文：target 含原文即过；同名 fixed 的「接口X」要求被跳过
    expect(checkTermGateWithIndex(idx, 'API', 'API').ok).toBe(true);
    expect(checkTermGateWithIndex(idx, 'API', '接口X').ok).toBe(false);
    expect(checkTermGateWithIndex(idx, 'API', '接口X')).toEqual(checkTermGate('API', '接口X', overridden));
    expect(checkTermGateWithIndex(idx, 'C++ 指南', 'C++ 指南').ok).toBe(true);
    expect(checkTermGateWithIndex(idx, 'C++ 指南', '指南').violations).toEqual(['fixed rendering missing: C++ -> C++']);
    expect(checkTermGateWithIndex(idx, 'emptyFixed 指南', '指南').ok).toBe(true);
    for (const [source, target] of [['API', '接口'], ['C++ 指南', '指南'], ['C++ 指南', 'C++ 指南'], ['emptyFixed 指南', '指南']] as Array<[string, string]>) {
      expect(checkTermGateWithIndex(idx, source, target)).toEqual(checkTermGate(source, target, overridden));
    }
  });

  it('与旧路径在固定种子随机样本上逐字段一致（3000 例）', () => {
    const rng = lcg(20261221);
    const pool: TermEntry[] = [
      { term: 'API', translation: '接口', kind: 'fixed' },
      { term: 'API v2', translation: '接口 v2', kind: 'fixed' },
      { term: 'APIs', translation: '接口们', kind: 'fixed' },
      { term: 'C++', translation: 'C++', kind: 'fixed' },
      { term: '(test)', translation: '(测试)', kind: 'fixed' },
      { term: 'a.b', translation: 'a点b', kind: 'fixed' },
      { term: 'New York', translation: '纽约', kind: 'keep' },
      { term: 'New', translation: '新', kind: 'keep' },
      { term: 'York', translation: '约克', kind: 'keep' },
      { term: 'AB', translation: '甲乙', kind: 'fixed' },
      { term: 'A', translation: '甲', kind: 'keep' },
      { term: '1', translation: '一', kind: 'fixed' },
      { term: '接口', translation: '接口', kind: 'keep' },
      { term: 'x+y', translation: 'x加y', kind: 'fixed' },
      { term: 'keep', translation: '', kind: 'fixed' },
    ];
    const pieces = ['API', 'API v2', 'APIs', 'C++', '(test)', 'a.b', 'aXb', 'New York', 'New', 'York', 'AB', 'A1B', 'A', '1', '接口', '接口 v2', '接口们', 'C++', '(测试)', 'a点b', '纽约', '新', '约克', '甲乙', '甲', '一', 'x+y', 'x加y', 'keep', 'KEEP', ' ', '使用', '的'];
    for (let i = 0; i < 3000; i++) {
      const termCount = Math.floor(rng() * 7);
      const sub: TermEntry[] = [];
      for (let k = 0; k < termCount; k++) {
        const base = pickFrom(rng, pool);
        sub.push({ term: base.term, translation: rng() < 0.2 ? '' : base.translation, kind: rng() < 0.5 ? 'keep' : 'fixed' });
      }
      const source = Array.from({ length: Math.floor(rng() * 6) }, () => pickFrom(rng, pieces)).join(' ');
      const target = Array.from({ length: Math.floor(rng() * 6) }, () => pickFrom(rng, pieces)).join(' ');
      const idx = buildTermGateIndex(sub);
      const fast = checkTermGateWithIndex(idx, source, target);
      const slow = checkTermGate(source, target, sub);
      if (JSON.stringify(fast) !== JSON.stringify(slow)) {
        throw new Error(`mismatch at iteration ${i}: ${JSON.stringify({ sub, source, target, fast, slow })}`);
      }
    }
  });
});

describe('semantic check index', () => {
  it('顺序覆盖删除不可用简单替换：覆盖术语按长度降序顺序删除，与旧路径一致', () => {
    const opts: SemanticCheckOptions = { coverageTerms: ['AB', '1'] };
    for (const [source, target] of [['A1B', 'A1B'], ['A1B', '甲乙'], ['AB', 'AB'], ['AB1', 'AB1'], ['A1B', '不同']] as Array<[string, string]>) {
      const idx = buildSemanticCheckIndex(opts);
      expect(semanticChecks(source, target, [], opts, idx)).toEqual(semanticChecks(source, target, [], opts));
    }
    const translated = semanticChecks('A1B', 'A1B', [], opts, buildSemanticCheckIndex(opts)).find((c) => c.name === 'translated');
    expect(translated?.passed).toBe(false);
    // 全由覆盖术语组成且删除顺序无关时，target===source 放行
    const fixedOnly: SemanticCheckOptions = { coverageTerms: ['API', '接口'] };
    const fixedIdx = buildSemanticCheckIndex(fixedOnly);
    expect(semanticChecks('API接口', 'API接口', [], fixedOnly, fixedIdx).find((c) => c.name === 'translated')?.passed).toBe(true);
    expect(semanticChecks('API接口', 'API接口', [], fixedOnly, fixedIdx)).toEqual(semanticChecks('API接口', 'API接口', [], fixedOnly));
  });

  it('容器术语、固定翻译缺一不可、专名/允许残留、未翻译标记在索引下保持一致', () => {
    const opts: SemanticCheckOptions = {
      fixedTerms: { 'API': ['接口'], 'API v2': ['接口', 'v2'], 'New York': ['纽约'] },
      coverageTerms: ['API', 'API v2', 'New York', '接口', 'v2', '纽约'],
      allowedResidueWords: new Set(['openai', 'gpt']),
    };
    const idx = buildSemanticCheckIndex(opts);
    const cases: Array<[string, string, string[]]> = [
      ['使用 API 完成', '使用 接口 完成', ['TOKEN']],
      ['使用 API 完成', '使用 完成', ['TOKEN']],
      ['使用 API v2 完成', '使用 接口 完成', []],
      ['使用 API v2 完成', '使用 接口 v2 完成', []],
      ['OpenAI 发布 GPT', 'OpenAI 发布 GPT', ['TOKEN']],
      ['OpenAI 发布 GPT', 'OpenAI TOKEN GPT', ['TOKEN']],
      ['New York', '纽约', []],
      ['使用 API 完成', '使用 接口 foo bar 完成', []],
    ];
    for (const [source, target, markers] of cases) {
      expect(semanticChecks(source, target, markers, opts, idx)).toEqual(semanticChecks(source, target, markers, opts));
    }
    const hit = semanticChecks('使用 API v2 完成', '使用 接口 完成', [], opts, idx);
    expect(hit.some((c) => c.name === 'contains-fixed-API')).toBe(false);
    expect(hit.find((c) => c.name === 'contains-fixed-API v2')?.passed).toBe(false);
    const residue = semanticChecks('使用 API 完成', '使用 接口 foo bar 完成', [], opts, idx).find((c) => c.name === 'english-residue');
    expect(residue?.passed).toBe(false);
    expect(residue?.detail).toBe('foo,bar');
  });

  it('未显式传 coverageTerms 时默认取 fixedTerms 键；未传 opts 时两路径一致', () => {
    const opts: SemanticCheckOptions = { fixedTerms: { 'API': ['接口'], 'C++': ['C++'] } };
    const idx = buildSemanticCheckIndex(opts);
    expect(idx.coverageSorted).toEqual(['API', 'C++']);
    for (const [source, target] of [['API', 'API'], ['API', '接口'], ['API C++', '接口 C++'], ['API C++', 'API C++'], ['', ''], ['API', '']] as Array<[string, string]>) {
      expect(semanticChecks(source, target, [], opts, idx)).toEqual(semanticChecks(source, target, [], opts));
      expect(semanticChecks(source, target)).toEqual(semanticChecks(source, target, [], {}, buildSemanticCheckIndex({})));
    }
  });

  it('与旧路径在固定种子随机样本上逐字段一致（2000 例）', () => {
    const rng = lcg(20261222);
    const fixedPool = ['API', 'API v2', 'C++', '(test)', 'a.b', 'New York', 'New', 'AB', 'A', '1', '接口'];
    const transPool = ['接口', '接口 v2', 'C++', '(测试)', 'a点b', '纽约', '新', '甲乙', '甲', '一', '', 'foo'];
    const coveragePool = ['API', 'API v2', 'C++', '(test)', 'a.b', 'New York', 'New', 'AB', 'A', '1', '接口', '接口 v2', '甲乙'];
    const wordPool = ['api', 'new', 'york', 'foo', 'bar', 'hello', 'world', 'gpt', 'openai', '', 'x'];
    const pieces = ['API', 'API v2', 'C++', '(test)', 'a.b', 'aXb', 'New York', 'New', 'York', 'AB', 'A1B', 'A', '1', '接口', '接口 v2', '接口 v2 完成', '(测试)', 'a点b', '纽约', '新', '甲乙', '甲', '一', 'foo', 'bar', 'hello', 'world', 'OpenAI', 'GPT', 'TOKEN', '<<1>>', '使用', '完成', ' ', '，'];
    const markerPool = ['TOKEN', '<<', '完成'];
    for (let i = 0; i < 2000; i++) {
      const opts: SemanticCheckOptions = {};
      if (rng() < 0.85) {
        const fixedTerms: Record<string, string[]> = {};
        const n = Math.floor(rng() * 5);
        for (let k = 0; k < n; k++) {
          fixedTerms[pickFrom(rng, fixedPool)] = subset(rng, transPool, 3);
        }
        opts.fixedTerms = fixedTerms;
      }
      if (rng() < 0.7) opts.coverageTerms = subset(rng, coveragePool, 6);
      if (rng() < 0.5) opts.allowedResidueWords = new Set(subset(rng, wordPool, 5));
      const source = Array.from({ length: Math.floor(rng() * 6) }, () => pickFrom(rng, pieces)).join(' ');
      const target = Array.from({ length: Math.floor(rng() * 6) }, () => pickFrom(rng, pieces)).join(' ');
      const markers = subset(rng, markerPool, 2);
      const idx = buildSemanticCheckIndex(opts);
      const fast = semanticChecks(source, target, markers, opts, idx);
      const slow = semanticChecks(source, target, markers, opts);
      if (JSON.stringify(fast) !== JSON.stringify(slow)) {
        throw new Error(`mismatch at iteration ${i}: ${JSON.stringify({ opts: { ...opts, allowedResidueWords: opts.allowedResidueWords ? [...opts.allowedResidueWords] : undefined }, source, target, markers, fast, slow })}`);
      }
    }
  });
});

describe('glossary snapshot', () => {
  const terms: TermEntry[] = [
    { term: 'API', translation: '接口', kind: 'fixed' },
    { term: 'New York', translation: 'New York', kind: 'keep' },
    { term: 'C++', translation: 'C++', kind: 'fixed' },
    { term: 'emptyTarget', translation: '', kind: 'fixed' },
  ];

  it('sameGlossaryTerms 逐项比较（含顺序敏感）', () => {
    expect(sameGlossaryTerms(terms, terms.map((t) => ({ ...t })))).toBe(true);
    expect(sameGlossaryTerms(terms, [...terms].reverse())).toBe(false);
    expect(sameGlossaryTerms(terms, [{ ...terms[0]!, translation: '别的' }, ...terms.slice(1)])).toBe(false);
    expect(sameGlossaryTerms(terms, [{ ...terms[0]!, kind: 'keep' }, ...terms.slice(1)])).toBe(false);
    expect(sameGlossaryTerms(terms, terms.slice(0, 3))).toBe(false);
    expect(sameGlossaryTerms([], [])).toBe(true);
    expect(sameGlossaryTerms([], terms)).toBe(false);
  });

  it('buildGlossarySnapshot 的派生字段与旧调用方逐条构建的选项一致', () => {
    const snap = buildGlossarySnapshot(terms, 1234);
    expect(snap.at).toBe(1234);
    expect(snap.terms).toBe(terms);
    expect(snap.batchTerms).toEqual(terms.map((t) => ({ term: t.term, kind: t.kind, translation: t.translation })));
    expect(snap.keepTerms).toEqual(['New York']);
    expect(snap.qaOptions.fixedTerms).toEqual({ 'API': ['接口'], 'C++': ['C++'] });
    expect(snap.qaOptions.coverageTerms).toEqual(['API', 'New York', 'C++', 'emptyTarget']);
    expect(snap.qaOptions.allowedResidueWords).toEqual(allowedResidueWordsFromTerms(terms));
    expect(snap.gateIndex).toEqual(buildTermGateIndex(terms));
    expect(snap.qaIndex).toEqual(buildSemanticCheckIndex(snap.qaOptions));
  });

  it('快照索引可直接驱动术语门禁与语义检查，结果与旧路径一致', () => {
    const snap = buildGlossarySnapshot(terms, 0);
    const samples: Array<[string, string]> = [
      ['使用 API 完成', '使用 接口 完成'],
      ['使用 API 完成', '使用 完成'],
      ['Visit New York', '访问 New York'],
      ['Visit New York', '访问 纽约'],
      ['C++ 指南', 'C++ 指南'],
      ['C++ 指南', '指南'],
      ['emptyTarget', '空目标'],
    ];
    for (const [source, target] of samples) {
      expect(checkTermGateWithIndex(snap.gateIndex, source, target)).toEqual(checkTermGate(source, target, snap.terms));
      expect(semanticChecks(source, target, [], snap.qaOptions, snap.qaIndex)).toEqual(semanticChecks(source, target, [], snap.qaOptions));
    }
    expect(checkTermGateWithIndex(snap.gateIndex, '使用 API 完成', '使用 接口 完成').ok).toBe(true);
  });
});
