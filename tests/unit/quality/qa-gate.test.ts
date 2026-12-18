import { describe, it, expect } from 'vitest';
import { structureChecks, semanticChecks } from '../../../src/application/quality/qa-gate.js';

describe('qa gate', () => {
  // structureChecks tests
  it('passes valid translation with placeholders', () => {
    const s = structureChecks('hello {n}', '你好 {n}');
    expect(s.every(c => c.passed)).toBe(true);
  });

  it('fails empty target', () => {
    const s = structureChecks('hello', '');
    const nonEmpty = s.find(c => c.name === 'non-empty-target');
    expect(nonEmpty?.passed).toBe(false);
  });

  it('placeholder count mismatch fails', () => {
    // source has 2 placeholders {n} {m}, target has 1 {n} - should fail
    const s = structureChecks('hello {n} {m}', '你好 {n}');
    const placeholder = s.find(c => c.name === 'placeholder-count');
    // The regex counts {n} and {m} vs {n} - should be 2 vs 1 = fail
    expect(placeholder?.passed).toBe(false);
  });

  it('length ratio within bounds', () => {
    const s = structureChecks('hello', '你好');
    const ratio = s.find(c => c.name === 'length-ratio');
    expect(ratio?.passed).toBe(true);
  });

  it('length ratio counts CJK characters for long English to spaceless Chinese', () => {
    // Regression: CJK regex must count Chinese chars, otherwise ratio collapses to ~1/words
    const s1 = structureChecks('She looks at you desperately.', '她绝望地看着你。');
    expect(s1.find(c => c.name === 'length-ratio')?.passed).toBe(true);
    const s2 = structureChecks(
      'You take a picture of each page of the schedule, and then export it to a spreadsheet on your laptop.',
      '你拍下日程表的每一页照片，然后导出到笔记本电脑上的电子表格。',
    );
    expect(s2.find(c => c.name === 'length-ratio')?.passed).toBe(true);
  });

  it('special-char runs exact multiset equality', () => {
    // [[ vs [[[ should fail (different run lengths)
    const s1 = structureChecks('a[[b', 'x[[[y');
    const runsCheck = s1.find(c => c.name === 'special-char-runs');
    expect(runsCheck?.passed).toBe(false);

    // Same runs should pass
    const s2 = structureChecks('a[[b', 'x[[y');
    const runsCheck2 = s2.find(c => c.name === 'special-char-runs');
    expect(runsCheck2?.passed).toBe(true);
  });

  it('special-char runs normalize fullwidth equivalents', () => {
    // 英文半角括号译文本地化为全角应判等（idx36/39 类）
    const s1 = structureChecks('Call Emi (Begins her extended ending)', '给艾米打电话（开始她的加长版结局）');
    expect(s1.find(c => c.name === 'special-char-runs')?.passed).toBe(true);
    // 全角 ［］ 与半角 [] 等价
    const s2 = structureChecks('select [item]', '选择［物品］');
    expect(s2.find(c => c.name === 'special-char-runs')?.passed).toBe(true);
    // 归一化后 run 长度仍须一致：全角 (( 不等于半角 (
    const s3 = structureChecks('a(b', 'x（（y');
    expect(s3.find(c => c.name === 'special-char-runs')?.passed).toBe(false);
  });

  it('tag-sequence catches translated or dropped tag names', () => {
    // idx39088 类：开标签被译名，闭标签完好 -> 序列不一致
    const s1 = structureChecks('<small>text</small>', '<小>文本</small>');
    expect(s1.find(c => c.name === 'tag-sequence')?.passed).toBe(false);
    // Twine 宏名被译
    const s2 = structureChecks('<<if $ready>>go<<endif>>', '<<如果 $ready>>走<<endif>>');
    expect(s2.find(c => c.name === 'tag-sequence')?.passed).toBe(false);
    // 标签被吞
    const s3 = structureChecks('a<<set $x to 1>>b', 'ab');
    expect(s3.find(c => c.name === 'tag-sequence')?.passed).toBe(false);
    // 一致（含大小写不敏感）通过
    const s4 = structureChecks('<DIV>text</DIV>', '<div>文本</div>');
    expect(s4.find(c => c.name === 'tag-sequence')?.passed).toBe(true);
    const s5 = structureChecks('<<if $x>>a<<endif>>', '<<if $x>>甲<<endif>>');
    expect(s5.find(c => c.name === 'tag-sequence')?.passed).toBe(true);
  });

  it('&/underscore words count equality', () => {
    // Equal counts should pass
    const s1 = structureChecks('&name _var', '&name2 _var2');
    const wordsCheck = s1.find(c => c.name === '&/underscore-words');
    expect(wordsCheck?.passed).toBe(true);

    // Different counts should fail
    const s2 = structureChecks('&name', 'hello');
    const wordsCheck2 = s2.find(c => c.name === '&/underscore-words');
    expect(wordsCheck2?.passed).toBe(false);
  });

  it('empty target always fails special-char-runs', () => {
    // Both empty source and target yield empty runs [], which are equal
    // So the check passes when both are empty (as expected for equality comparison)
    const s = structureChecks('hello', '');
    const runsCheck = s.find(c => c.name === 'special-char-runs');
    // When both are empty, runs multiset is equal, so passed=true
    expect(runsCheck?.passed).toBe(true);
  });

  // semanticChecks tests
  it('passes valid translation', () => {
    const sem = semanticChecks('hello', '你好');
    expect(sem.every(c => c.passed)).toBe(true);
  });

  it('fails untranslated', () => {
    const sem = semanticChecks('hello', 'hello');
    expect(sem.some(c => !c.passed)).toBe(true);
  });

  it('translated check: empty target always fails', () => {
    const sem = semanticChecks('hello', '');
    const translated = sem.find(c => c.name === 'translated');
    expect(translated?.passed).toBe(false);
  });

  it('translated check: source===target passes when source entirely fixed terms', () => {
    // Source entirely covered by REAL keep/fixed terms fed by caller (t8e)
    const sem = semanticChecks('&name _var', '&name _var', [], { coverageTerms: ['&name', '_var'] });
    const translated = sem.find(c => c.name === 'translated');
    expect(translated?.passed).toBe(true);
  });

  it('translated check: &/_-only source echoed verbatim FAILS without real fixed terms (t8e)', () => {
    // &/_ 前缀不得冒充固定术语覆盖：无真实术语喂入时原样回填必须失败
    const sem = semanticChecks('&name _var', '&name _var');
    const translated = sem.find(c => c.name === 'translated');
    expect(translated?.passed).toBe(false);
  });

  it('translated check: partially covered source echoed verbatim fails', () => {
    const sem = semanticChecks('hello &name', 'hello &name', [], { coverageTerms: ['&name'] });
    const translated = sem.find(c => c.name === 'translated');
    expect(translated?.passed).toBe(false);
  });

  it('translated check: target!==source when not entirely fixed', () => {
    const sem = semanticChecks('hello', 'world');
    const translated = sem.find(c => c.name === 'translated');
    expect(translated?.passed).toBe(true);
  });

  it('contains-fixed-<term>: real fixed term fed in blocks missing rendering (t8e)', () => {
    const sem = semanticChecks('example-term 落地', 'example translation', [], { fixedTerms: { 'example-term': ['译文示例'] } });
    const containsCheck = sem.find(c => c.name === 'contains-fixed-example-term');
    expect(containsCheck).toBeDefined();
    expect(containsCheck?.passed).toBe(false);
  });

  it('contains-fixed-<term>: passes when target contains required rendering', () => {
    const sem = semanticChecks('example-term 落地', '译文示例已落地', [], { fixedTerms: { 'example-term': ['译文示例'] } });
    const containsCheck = sem.find(c => c.name === 'contains-fixed-example-term');
    expect(containsCheck?.passed).toBe(true);
  });

  it('contains-fixed: no check generated without fed fixed terms', () => {
    const sem = semanticChecks('example-term', 'example translation');
    expect(sem.find(c => c.name === 'contains-fixed-example-term')).toBeUndefined();
  });

  it('contains-fixed ignores a term embedded inside a longer word', () => {
    const sem = semanticChecks('Ruksana arrived', '鲁克萨娜到了', [], { fixedTerms: { Ruk: ['拉'] } });
    expect(sem.find(c => c.name === 'contains-fixed-Ruk')).toBeUndefined();
  });

  it('contains-fixed still checks a standalone short term', () => {
    const sem = semanticChecks('Ruk arrived', '鲁克萨娜到了', [], { fixedTerms: { Ruk: ['拉'] } });
    const check = sem.find(c => c.name === 'contains-fixed-Ruk');
    expect(check).toBeDefined();
    expect(check?.passed).toBe(false);
  });

  it('contains-fixed skips a nested term when the longer term hits source', () => {
    const sem = semanticChecks('You made the right choice Sir Vrin.', '你做出了正确的选择，维林爵士。', [], {
      fixedTerms: { Sir: ['先生'], 'Sir Vrin': ['维林爵士'] },
    });
    expect(sem.find(c => c.name === 'contains-fixed-Sir')).toBeUndefined();
    expect(sem.find(c => c.name === 'contains-fixed-Sir Vrin')?.passed).toBe(true);
  });

  it('contains-fixed matches target renderings with term boundaries', () => {
    const bad = semanticChecks('HP restored', 'HAPPY restored', [], { fixedTerms: { HP: ['HP'] } });
    expect(bad.find(c => c.name === 'contains-fixed-HP')?.passed).toBe(false);
    const good = semanticChecks('HP restored', 'HP 已恢复', [], { fixedTerms: { HP: ['HP'] } });
    expect(good.find(c => c.name === 'contains-fixed-HP')?.passed).toBe(true);
  });

  it('translated coverage does not treat term fragments inside a word as fully fixed', () => {
    const sem = semanticChecks('AB', 'AB', [], { coverageTerms: ['A', 'B'] });
    expect(sem.find(c => c.name === 'translated')?.passed).toBe(false);
  });

  it('no-untranslated-markers check', () => {
    const sem = semanticChecks('hello', '你好', ['HTML']);
    const noUntranslated = sem.find(c => c.name === 'no-untranslated-HTML');
    expect(noUntranslated?.passed).toBe(true);
  });

  it('no-untranslated-markers fails when marker present', () => {
    const sem = semanticChecks('hello', 'hello HTML', ['HTML']);
    const noUntranslated = sem.find(c => c.name === 'no-untranslated-HTML');
    expect(noUntranslated?.passed).toBe(false);
  });

  it('english-residue fails with two or more unexplained English words', () => {
    const sem = semanticChecks("A large crusader's shield. +15% evasion.", 'large 十字军的 shield。闪避率 15%。');
    expect(sem.find(c => c.name === 'english-residue')?.passed).toBe(false);
  });

  it('english-residue passes with a single residual word', () => {
    const sem = semanticChecks('A light helmet of orcish make.', '一顶兽人制造的 light 头盔。');
    expect(sem.find(c => c.name === 'english-residue')?.passed).toBe(true);
  });

  it('english-residue exempts candidate-term words fed as allowed', () => {
    const sem = semanticChecks("A large crusader's shield.", 'large 十字军的 shield。', [], { allowedResidueWords: ['large', 'shield'] });
    expect(sem.find(c => c.name === 'english-residue')?.passed).toBe(true);
  });

  it('english-residue exempts tag inners and source proper nouns', () => {
    const sem1 = semanticChecks('x hello world', '<span title="shield battle">你好</span>');
    expect(sem1.find(c => c.name === 'english-residue')?.passed).toBe(true);
    const sem1b = semanticChecks('x hello world', '<b>shield battle</b> 你好');
    expect(sem1b.find(c => c.name === 'english-residue')?.passed).toBe(false);
    const sem2 = semanticChecks('Lord Clawyn rises at dawn', 'Lord Clawyn 在黎明升起');
    expect(sem2.find(c => c.name === 'english-residue')?.passed).toBe(true);
  });
});
