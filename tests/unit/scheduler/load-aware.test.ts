import { describe, expect, it } from 'vitest';
import { NodeLoadTracker } from '../../../src/application/scheduler/load-tracker.js';
import { Scheduler } from '../../../src/application/scheduler/scheduler.js';
import { DEFAULT_SCHEDULER_CONFIG } from '../../../src/application/scheduler/types.js';

const item = { idx: 0, kind: 'plain' as const, text: 'hi' };

function makeScheduler(tracker?: NodeLoadTracker): Scheduler {
  const s = new Scheduler(DEFAULT_SCHEDULER_CONFIG, tracker);
  s.setNodes([
    { id: 'a', priority: 20, batch: true, maxChars: 100, adult: false, enabled: true, failureRate: 0 },
    { id: 'b', priority: 10, batch: true, maxChars: 100, adult: false, enabled: true, failureRate: 0 },
  ]);
  return s;
}

function pickCounts(s: Scheduler, n: number): Record<string, number> {
  const counts: Record<string, number> = { a: 0, b: 0 };
  for (let i = 0; i < n; i++) {
    const id = s.pickNode(item)?.id ?? '';
    counts[id] = (counts[id] ?? 0) + 1;
  }
  return counts;
}

describe('scheduler load-aware weights', () => {
  it('favors the reliable node after repeated call failures without starving the other', () => {
    const s = makeScheduler();
    for (let i = 0; i < 10; i++) {
      s.recordCall('a', 100, false);
      s.recordCall('b', 100, true);
    }
    const counts = pickCounts(s, 30);
    expect(counts.b).toBeGreaterThan(counts.a);
    expect(counts.a).toBeGreaterThan(0);
  });

  it('favors the lower-latency node once both have enough successful samples', () => {
    const s = makeScheduler();
    for (let i = 0; i < 5; i++) {
      s.recordCall('a', 1000, true);
      s.recordCall('b', 100, true);
    }
    const counts = pickCounts(s, 30);
    expect(counts.b).toBeGreaterThan(counts.a);
    expect(counts.a).toBeGreaterThan(0);
  });

  it('downweights a node with repeated placeholder validation failures', () => {
    const s = makeScheduler();
    for (let i = 0; i < 5; i++) {
      s.recordPlaceholderValidation('a', false);
      s.recordPlaceholderValidation('b', true);
    }
    const counts = pickCounts(s, 30);
    expect(counts.b).toBeGreaterThan(counts.a);
  });

  it('downweights a node whose batch responses repeatedly fail separator matching', () => {
    const s = makeScheduler();
    for (let i = 0; i < 5; i++) {
      s.recordBatchOutcome('a', false);
      s.recordBatchOutcome('b', true);
    }
    const counts = pickCounts(s, 30);
    expect(counts.b).toBeGreaterThan(counts.a);
  });

  it('prefers the node with less in-flight load when health is equal', () => {
    const s = makeScheduler();
    s.acquireNode('a');
    const counts = pickCounts(s, 30);
    expect(counts.b).toBeGreaterThan(counts.a);
    s.releaseNode('a');
  });

  it('shares observations across scheduler instances through a tracker', () => {
    const tracker = new NodeLoadTracker();
    const first = makeScheduler(tracker);
    for (let i = 0; i < 10; i++) first.recordCall('a', 50, false);

    const second = makeScheduler(tracker);
    const counts = pickCounts(second, 30);
    expect(counts.b).toBeGreaterThan(counts.a);
  });

  it('only records successful-call latency so fast failures do not look healthy', () => {
    const tracker = new NodeLoadTracker();
    tracker.recordCall('a', 500, true);
    tracker.recordCall('a', 1, false);
    const snapshot = tracker.snapshot('a');
    expect(snapshot?.calls).toBe(2);
    expect(snapshot?.okRate).toBeLessThan(1);
    expect(snapshot?.latencyMs).toBe(500);
    expect(snapshot?.latencySamples).toBe(1);
  });
});
