import { describe, expect, it } from 'vitest';
import { GlobalBatchBudget } from '../../../src/application/translation/global-budget.js';
import { ResourcePressureMonitor, type ResourceSnapshot } from '../../../src/application/translation/resource-pressure.js';

const MB = 1024 * 1024;

function fakeMonitor(samples: { rssMb: number; loopDelayMs?: number }[], transitions: ResourceSnapshot[]) {
  let i = 0;
  const monitor = new ResourcePressureMonitor({
    limitMb: 100,
    pressurePct: 80,
    releasePct: 65,
    holdPct: 60,
    sample: () => {
      const s = samples[Math.min(i, samples.length - 1)] ?? { rssMb: 0 };
      i++;
      return { rssBytes: (s.rssMb ?? 0) * MB, loopDelayMs: s.loopDelayMs ?? 0 };
    },
    onTransition: (s) => transitions.push(s),
  });
  return monitor;
}

describe('ResourcePressureMonitor', () => {
  it('classifies low/medium/high by rss percentage of the limit (80/65/60)', () => {
    const transitions: ResourceSnapshot[] = [];
    const m = fakeMonitor([
      { rssMb: 50 },
      { rssMb: 60 },
      { rssMb: 79 },
      { rssMb: 80 },
      { rssMb: 70 },
      { rssMb: 64 },
      { rssMb: 50 },
    ], transitions);
    expect(m.sampleOnce().level).toBe('low');
    expect(m.sampleOnce().level).toBe('medium');
    expect(m.sampleOnce().level).toBe('medium');
    expect(m.sampleOnce()).toMatchObject({ level: 'high', pressured: true, rssPct: 80 });
    // 滞后锁存：70% 未跌破 65% 恢复线，仍高压
    expect(m.sampleOnce()).toMatchObject({ level: 'high', pressured: true, rssPct: 70 });
    // 跌破恢复线解除高压；60% 仍在中压线 → medium
    expect(m.sampleOnce()).toMatchObject({ level: 'medium', pressured: false, rssPct: 64 });
    expect(m.sampleOnce().level).toBe('low');
    expect(transitions.map((t) => t.level)).toEqual(['medium', 'high', 'medium', 'low']);
  });

  it('enters high on event-loop p95 delay even when rss is low, and releases after the window flushes', () => {
    const transitions: ResourceSnapshot[] = [];
    const samples = [
      { rssMb: 10, loopDelayMs: 150 },
      ...Array.from({ length: 60 }, () => ({ rssMb: 10, loopDelayMs: 0 })),
    ];
    const m = fakeMonitor(samples, transitions);
    expect(m.sampleOnce()).toMatchObject({ level: 'high', pressured: true });
    let last = m.snapshot();
    for (let k = 0; k < 60; k++) last = m.sampleOnce();
    expect(last).toMatchObject({ level: 'low', pressured: false });
  });

  it('fires onStall once per stall episode and re-arms after drift recovers', () => {
    const drifts: number[] = [];
    let current = { rssBytes: 10 * MB, loopDelayMs: 0 };
    const m = new ResourcePressureMonitor({
      limitMb: 100,
      pressurePct: 80,
      releasePct: 65,
      holdPct: 60,
      stallMs: 3000,
      sample: () => current,
      onStall: (_s, driftMs) => { drifts.push(driftMs); },
    });
    const tick = (loopDelayMs: number) => { current = { rssBytes: 10 * MB, loopDelayMs }; m.sampleOnce(); };
    tick(0);
    tick(5000);
    tick(5000);
    tick(100);
    tick(4000);
    expect(drifts).toEqual([5000, 4000]);
  });

  it('notifies subscribers when pressure clears', () => {
    const transitions: ResourceSnapshot[] = [];
    const m = fakeMonitor([{ rssMb: 90 }, { rssMb: 10 }], transitions);
    let notified = 0;
    m.subscribe(() => { notified++; });
    m.sampleOnce();
    expect(m.isPressured()).toBe(true);
    m.sampleOnce();
    expect(m.isPressured()).toBe(false);
    expect(notified).toBe(1);
  });
});

class FakePressure {
  pressured = false;
  private subs = new Set<() => void>();
  isPressured = () => this.pressured;
  subscribe = (cb: () => void) => { this.subs.add(cb); return () => { this.subs.delete(cb); }; };
  set(v: boolean) {
    this.pressured = v;
    if (!v) for (const cb of this.subs) cb();
  }
}

describe('GlobalBatchBudget pressure gate', () => {
  it('queues new acquires while pressured and grants them when pressure clears', async () => {
    const pressure = new FakePressure();
    pressure.pressured = true;
    const budget = new GlobalBatchBudget(() => 2, undefined, pressure);
    let granted: boolean | null = null;
    const pending = budget.acquire('a').then((v) => { granted = v; return v; });
    await new Promise((r) => setTimeout(r, 30));
    expect(granted).toBeNull();
    expect(budget.snapshot()).toMatchObject({ globalInFlight: 0, waiting: 1 });
    pressure.set(false);
    await expect(pending).resolves.toBe(true);
    expect(budget.snapshot().globalInFlight).toBe(1);
  });

  it('does not disturb batches already granted when pressure rises', async () => {
    const pressure = new FakePressure();
    const budget = new GlobalBatchBudget(() => 2, undefined, pressure);
    await expect(budget.acquire('a')).resolves.toBe(true);
    pressure.pressured = true;
    expect(budget.snapshot().globalInFlight).toBe(1);
    let second: boolean | null = null;
    const pending = budget.acquire('b').then((v) => { second = v; return v; });
    await new Promise((r) => setTimeout(r, 30));
    expect(second).toBeNull();
    pressure.set(false);
    await expect(pending).resolves.toBe(true);
  });

  it('still aborts a pressured-queued waiter on stop without consuming a slot', async () => {
    const pressure = new FakePressure();
    pressure.pressured = true;
    const budget = new GlobalBatchBudget(() => 1, undefined, pressure);
    let stopped = false;
    const aborted = budget.acquire('stopping', () => stopped);
    stopped = true;
    await expect(aborted).resolves.toBe(false);
    expect(budget.snapshot().globalInFlight).toBe(0);
  });
});
