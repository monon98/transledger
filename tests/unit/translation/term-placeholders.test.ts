import { describe, it, expect } from 'vitest';
import {
  applyTermPlaceholders,
  restoreTermPlaceholders,
  validateTermPlaceholders,
  termPlaceholdersOk,
  termPlaceholdersFixedIntact,
  hasTermPlaceholders,
  termPlaceholderToken,
} from '../../../src/application/translation/send-text.js';

describe('term placeholder token', () => {
  it('uses ⟦T{n}⟧ form isolated from protectTags ⟦n⟧', () => {
    expect(termPlaceholderToken(0)).toBe('⟦T0⟧');
    expect(termPlaceholderToken(12)).toBe('⟦T12⟧');
    expect(hasTermPlaceholders('a ⟦T3⟧ b')).toBe(true);
    expect(hasTermPlaceholders('a ⟦3⟧ b')).toBe(false);
  });
});

describe('applyTermPlaceholders', () => {
  it('keep: pure-ASCII term uses word-boundary matching', () => {
    const r = applyTermPlaceholders('Attack Dragon inside DragonDen now', [
      { term: 'Dragon', kind: 'keep', translation: '' },
    ]);
    expect(r.placeholders).toHaveLength(1);
    expect(r.placeholders[0]).toEqual({ token: '⟦T0⟧', restore: 'Dragon', kind: 'keep' });
    expect(r.text).toBe('Attack ⟦T0⟧ inside DragonDen now');
  });

  it('keep: non-ASCII term uses substring matching', () => {
    const r = applyTermPlaceholders('炎龙出现了，众人都退开', [
      { term: '炎龙', kind: 'keep', translation: '' },
    ]);
    expect(r.placeholders).toEqual([{ token: '⟦T0⟧', restore: '炎龙', kind: 'keep' }]);
    expect(r.text).toContain('⟦T0⟧出现了');
  });

  it('fixed: substring match restored to fixed translation', () => {
    const r = applyTermPlaceholders('The Zephyr Blade gleams', [
      { term: 'Zephyr Blade', kind: 'fixed', translation: '泽菲尔之刃' },
    ]);
    expect(r.placeholders).toEqual([{ token: '⟦T0⟧', restore: '泽菲尔之刃', kind: 'fixed' }]);
    expect(r.text).toBe('The ⟦T0⟧ gleams');
  });

  it('longer terms win; contained shorter term is not re-matched inside token', () => {
    const r = applyTermPlaceholders('The Zephyr Blade falls', [
      { term: 'Blade', kind: 'fixed', translation: '之刃' },
      { term: 'Zephyr Blade', kind: 'fixed', translation: '泽菲尔之刃' },
    ]);
    expect(r.placeholders).toEqual([{ token: '⟦T0⟧', restore: '泽菲尔之刃', kind: 'fixed' }]);
  });

  it('each occurrence gets an independent number', () => {
    const r = applyTermPlaceholders('Dragon vs Dragon again', [
      { term: 'Dragon', kind: 'keep', translation: '' },
    ]);
    expect(r.placeholders.map((p) => p.token)).toEqual(['⟦T0⟧', '⟦T1⟧']);
    expect(r.text).toBe('⟦T0⟧ vs ⟦T1⟧ again');
  });

  it('source already containing ⟦T{n}⟧ skips the whole entry (collision)', () => {
    const src = 'already ⟦T0⟧ inside Dragon tale';
    const r = applyTermPlaceholders(src, [{ term: 'Dragon', kind: 'keep', translation: '' }]);
    expect(r.placeholders).toEqual([]);
    expect(r.text).toBe(src);
  });

  it('keep overrides fixed of the same name (gate parity)', () => {
    const r = applyTermPlaceholders('Dragon rises', [
      { term: 'Dragon', kind: 'keep', translation: '' },
      { term: 'dragon', kind: 'fixed', translation: '龙' },
    ]);
    expect(r.placeholders).toEqual([{ token: '⟦T0⟧', restore: 'Dragon', kind: 'keep' }]);
  });

  it('fixed with empty translation is skipped', () => {
    const r = applyTermPlaceholders('a Zephyr here', [
      { term: 'Zephyr', kind: 'fixed', translation: '' },
    ]);
    expect(r.placeholders).toEqual([]);
    expect(r.text).toBe('a Zephyr here');
  });

  it('no hit leaves text untouched', () => {
    const r = applyTermPlaceholders('plain text only', [
      { term: 'Dragon', kind: 'keep', translation: '' },
    ]);
    expect(r).toEqual({ text: 'plain text only', placeholders: [] });
  });
});

describe('termPlaceholdersOk / restoreTermPlaceholders', () => {
  const ph = [
    { token: '⟦T0⟧', restore: 'Dragon' },
    { token: '⟦T1⟧', restore: '泽菲尔之刃' },
  ];

  it('exact once each passes; node-reordered tokens restore in output order', () => {
    const out = '⟦T1⟧ 与 ⟦T0⟧ 相对';
    expect(termPlaceholdersOk(out, ph)).toBe(true);
    expect(restoreTermPlaceholders(out, ph)).toEqual({ text: '泽菲尔之刃 与 Dragon 相对', ok: true });
  });

  it('missing token fails strict count but present tokens still restore', () => {
    const out = '泽菲尔之刃 与 ⟦T0⟧ 相对';
    expect(termPlaceholdersOk(out, ph)).toBe(false);
    const r = restoreTermPlaceholders(out, ph);
    expect(r.ok).toBe(false);
    expect(r.text).toBe('泽菲尔之刃 与 Dragon 相对');
  });

  it('duplicated token fails strict count', () => {
    expect(termPlaceholdersOk('⟦T0⟧ ⟦T0⟧ ⟦T1⟧', ph)).toBe(false);
  });

  it('stray unplanned token fails strict count', () => {
    expect(termPlaceholdersOk('⟦T0⟧ ⟦T1⟧ ⟦T9⟧', ph)).toBe(false);
  });

  it('stripped-bracket residue (bare T0) fails strict count', () => {
    // gin 探针中的典型失败形态：⟦⟧ 被剥，只剩裸 T0
    expect(termPlaceholdersOk('T0 与 T1 相对', ph)).toBe(false);
  });

  it('quote-wrapped and half-stripped tokens normalize back to strict tokens', () => {
    expect(validateTermPlaceholders('“T0” 与 【T1】', ph).ok).toBe(true);
    expect(restoreTermPlaceholders('“T0” 与 【T1】', ph)).toEqual({ text: 'Dragon 与 泽菲尔之刃', ok: true });
    expect(termPlaceholdersOk('⟦T1♪ 与 T0⟧', ph)).toBe(true);
    expect(restoreTermPlaceholders('⟦T1♪ 与 T0⟧', ph)).toEqual({ text: '泽菲尔之刃 与 Dragon', ok: true });
  });

  it('empty expectation always passes', () => {
    expect(termPlaceholdersOk('anything ⟦T5⟧', [])).toBe(true);
    expect(validateTermPlaceholders('anything ⟦T5⟧', [])).toEqual({ ok: true, reasons: [], missing: [], duplicated: [], unexpected: [] });
    expect(restoreTermPlaceholders('unchanged', [])).toEqual({ text: 'unchanged', ok: true });
  });

  it('validateTermPlaceholders reports missing, duplicate and unexpected details', () => {
    const v = validateTermPlaceholders('⟦T0⟧ ⟦T0⟧ ⟦T9⟧', ph);
    expect(v.ok).toBe(false);
    expect(v.reasons).toEqual(['missing', 'duplicate', 'unexpected']);
    expect(v.missing).toEqual(['⟦T1⟧']);
    expect(v.duplicated).toEqual(['⟦T0⟧']);
    expect(v.unexpected).toEqual(['⟦T9⟧']);
    const ok = validateTermPlaceholders('⟦T1⟧ ⟦T0⟧', ph);
    expect(ok).toEqual({ ok: true, reasons: [], missing: [], duplicated: [], unexpected: [] });
  });
});

describe('termPlaceholdersFixedIntact', () => {
  const ph = [
    { token: '⟦T0⟧', restore: '泽菲尔之刃', kind: 'fixed' as const },
    { token: '⟦T1⟧', restore: 'Dragon', kind: 'keep' as const },
  ];

  it('keep token missing but fixed intact passes', () => {
    expect(termPlaceholdersFixedIntact('攻击 ⟦T0⟧ 现在', ph)).toBe(true);
  });

  it('fixed token missing fails', () => {
    expect(termPlaceholdersFixedIntact('攻击 Dragon 现在', ph)).toBe(false);
  });

  it('fixed token duplicated fails', () => {
    expect(termPlaceholdersFixedIntact('⟦T0⟧ ⟦T0⟧ ⟦T1⟧', ph)).toBe(false);
  });

  it('stray unplanned token fails', () => {
    expect(termPlaceholdersFixedIntact('⟦T0⟧ ⟦T1⟧ ⟦T9⟧', ph)).toBe(false);
  });

  it('keep token duplicated does not fail', () => {
    expect(termPlaceholdersFixedIntact('⟦T0⟧ ⟦T1⟧ ⟦T1⟧', ph)).toBe(true);
  });

  it('fixed token with wrapped or half-stripped decorations stays intact', () => {
    expect(termPlaceholdersFixedIntact('“T0” 与 ⟦T1♪', ph)).toBe(true);
  });
});
