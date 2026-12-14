import { describe, expect, it } from 'vitest';
import { GlobalBatchBudget } from '../../../src/application/translation/global-budget.js';

describe('GlobalBatchBudget', () => {
  it('grants up to cap immediately and queues the rest until release', async () => {
    const budget = new GlobalBatchBudget(() => 2);
    await expect(budget.acquire('a')).resolves.toBe(true);
    await expect(budget.acquire('b')).resolves.toBe(true);
    let third: boolean | null = null;
    const pending = budget.acquire('c').then((v) => { third = v; return v; });
    await new Promise((r) => setTimeout(r, 30));
    expect(third).toBeNull();
    expect(budget.snapshot()).toEqual({ globalInFlight: 2, globalCap: 2, waiting: 1 });
    budget.release();
    await expect(pending).resolves.toBe(true);
    expect(budget.snapshot().globalInFlight).toBe(2);
  });

  it('serves queued waiters in FIFO order across tasks', async () => {
    const budget = new GlobalBatchBudget(() => 1);
    await budget.acquire('a');
    const order: string[] = [];
    const pSecond = budget.acquire('second').then(() => { order.push('second'); });
    const pThird = budget.acquire('third').then(() => { order.push('third'); });
    budget.release();
    await pSecond;
    expect(order).toEqual(['second']);
    budget.release();
    await pThird;
    expect(order).toEqual(['second', 'third']);
  });

  it('aborts a queued waiter when its stop predicate fires, without consuming a slot', async () => {
    const budget = new GlobalBatchBudget(() => 1);
    await budget.acquire('holder');
    let stopped = false;
    const aborted = budget.acquire('stopping', () => stopped);
    const next = budget.acquire('next');
    stopped = true;
    await expect(aborted).resolves.toBe(false);
    expect(budget.snapshot().globalInFlight).toBe(1);
    budget.release();
    await expect(next).resolves.toBe(true);
  });

  it('refuses immediately when already stopped', async () => {
    const budget = new GlobalBatchBudget(() => 5);
    await expect(budget.acquire('x', () => true)).resolves.toBe(false);
    expect(budget.snapshot().globalInFlight).toBe(0);
  });

  it('applies a raised cap on the next wake', async () => {
    let cap = 1;
    const budget = new GlobalBatchBudget(() => cap);
    await budget.acquire('a');
    const p1 = budget.acquire('b');
    const p2 = budget.acquire('c');
    cap = 3;
    budget.release();
    await expect(p1).resolves.toBe(true);
    await expect(p2).resolves.toBe(true);
    expect(budget.snapshot()).toEqual({ globalInFlight: 2, globalCap: 3, waiting: 0 });
  });

  it('applies a lowered cap by holding new grants until in-flight drops below it', async () => {
    let cap = 3;
    const budget = new GlobalBatchBudget(() => cap);
    await budget.acquire('a');
    await budget.acquire('b');
    cap = 1;
    let granted: boolean | null = null;
    const pending = budget.acquire('c').then((v) => { granted = v; return v; });
    budget.release();
    await new Promise((r) => setTimeout(r, 30));
    expect(granted).toBeNull();
    budget.release();
    await expect(pending).resolves.toBe(true);
  });

  it('never lets in-flight go negative on extra releases', async () => {
    const budget = new GlobalBatchBudget(() => 2);
    budget.release();
    budget.release();
    expect(budget.snapshot().globalInFlight).toBe(0);
    await expect(budget.acquire('a')).resolves.toBe(true);
    expect(budget.snapshot().globalInFlight).toBe(1);
  });
});
