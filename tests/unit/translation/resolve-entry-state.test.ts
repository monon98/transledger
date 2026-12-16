import { describe, it, expect } from 'vitest';
import { resolveEntryState } from '../../../src/infrastructure/storage/ledger.js';

const base = {
  ok: true,
  isRetranslation: false,
  hasHistoryVersions: false,
  termGateOk: true,
  qaStructureFailed: false,
  qaStructureExhausted: false,
  qaSemanticFailed: false,
  keepOriginalHit: false,
};

describe('resolveEntryState (t8 failure semantics)', () => {
  it('(b) transport/node error -> requeue, never settles failed/retranslated', () => {
    const r = resolveEntryState('untranslated', { ...base, ok: false, transportFailed: true, failureType: 'rate_limited' });
    expect(r.requeue).toBe(true);
    expect(r.state).toBe('untranslated');
    const r2 = resolveEntryState('translated', { ...base, ok: false, transportFailed: true });
    expect(r2.requeue).toBe(true);
    expect(r2.state).toBe('translated');
  });

  it('(c) structure failure exhausted on all nodes -> retranslated/structure', () => {
    const r = resolveEntryState(undefined, { ...base, qaStructureFailed: true, qaStructureExhausted: true });
    expect(r).toMatchObject({ state: 'retranslated', stateReason: 'structure' });
  });

  it('(d) node ok but term gate failed -> retranslated/gate (not needs_retranslate loop)', () => {
    const r = resolveEntryState(undefined, { ...base, termGateOk: false });
    expect(r).toMatchObject({ state: 'retranslated', stateReason: 'gate' });
    expect(r.requeue).toBeUndefined();
  });

  it('(d) node ok but semantic QA failed -> retranslated/gate', () => {
    const r = resolveEntryState(undefined, { ...base, qaSemanticFailed: true });
    expect(r).toMatchObject({ state: 'retranslated', stateReason: 'gate' });
  });

  it('(d) mixed-batch single structure failure (not exhausted) -> retranslated/gate, batch-mates unaffected', () => {
    const r = resolveEntryState(undefined, { ...base, qaStructureFailed: true, qaStructureExhausted: false });
    expect(r).toMatchObject({ state: 'retranslated', stateReason: 'gate' });
  });

  it('(d) gate failure regardless of retranslation -> retranslated/gate', () => {
    const r = resolveEntryState('needs_retranslate', { ...base, isRetranslation: true, hasHistoryVersions: true, termGateOk: false });
    expect(r).toMatchObject({ state: 'retranslated', stateReason: 'gate' });
  });

  it('(d) keep-original auto-judge hit -> kept_original/keep_original', () => {
    const r = resolveEntryState('needs_retranslate', { ...base, isRetranslation: true, termGateOk: false, keepOriginalHit: true });
    expect(r).toMatchObject({ state: 'kept_original', stateReason: 'keep_original' });
  });

  it('(h) retranslation adopt -> translated (待选择由结算层改判); first translation -> translated', () => {
    expect(resolveEntryState('needs_retranslate', { ...base, isRetranslation: true }).state).toBe('translated');
    expect(resolveEntryState(undefined, base).state).toBe('translated');
  });

  it('(f) empty target fails gates upstream; resolver without ok never gate-settles', () => {
    // ok=false + gates failed but no transportFailed flag: falls to failureType/prior, not gate settlement
    const r = resolveEntryState(undefined, { ...base, ok: false, termGateOk: false, qaSemanticFailed: true, failureType: 'unknown' });
    expect(r.state).toBe('failed');
  });

  it('empty target with gate failures -> untranslated (no translation to keep)', () => {
    const r = resolveEntryState(undefined, { ...base, termGateOk: false, qaSemanticFailed: true, targetEmpty: true });
    expect(r.state).toBe('untranslated');
  });
});
