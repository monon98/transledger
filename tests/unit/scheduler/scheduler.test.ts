import { describe, it, expect } from 'vitest';
import { Scheduler } from '../../../src/application/scheduler/scheduler.js';
import { DEFAULT_SCHEDULER_CONFIG } from '../../../src/application/scheduler/types.js';

describe('scheduler', () => {
  it('picks node by priority (batch > maxChars > failureRate)', () => {
    const s = new Scheduler(DEFAULT_SCHEDULER_CONFIG);
    s.setNodes([
      { id: 'a', batch: false, maxChars: 100, adult: false, enabled: true, failureRate: 0.1 },
      { id: 'b', batch: true, maxChars: 200, adult: false, enabled: true, failureRate: 0.2 },
    ]);
    const node = s.pickNode({ idx: 0, kind: 'plain', text: 'hi' });
    expect(node?.id).toBe('b');
  });

  it('cooldown skips failed node', () => {
    const s = new Scheduler({ ...DEFAULT_SCHEDULER_CONFIG, cooldownMs: 100000 });
    s.setNodes([{ id: 'a', batch: true, maxChars: 100, adult: false, enabled: true, failureRate: 0 }]);
    s.recordFailure('a', 'boom');
    const node = s.pickNode({ idx: 0, kind: 'plain', text: 'hi' });
    expect(node).toBeNull();
  });

  it('assembleBatch reaches ~80% maxChars', () => {
    const s = new Scheduler(DEFAULT_SCHEDULER_CONFIG);
    const node = { id: 'n', batch: true, maxChars: 100, adult: false, enabled: true, failureRate: 0 };
    const items = [
      { idx: 0, kind: 'plain' as const, text: 'a'.repeat(40) },
      { idx: 1, kind: 'plain' as const, text: 'b'.repeat(40) },
      { idx: 2, kind: 'plain' as const, text: 'c'.repeat(40) },
    ];
    const batch = s.assembleBatch(node, items);
    expect(batch.length).toBeGreaterThanOrEqual(2);
  });

  it('avoidNodeId excludes node when alternatives exist', () => {
    const s = new Scheduler(DEFAULT_SCHEDULER_CONFIG);
    s.setNodes([
      { id: 'a', batch: true, maxChars: 100, adult: false, enabled: true, failureRate: 0 },
      { id: 'b', batch: true, maxChars: 100, adult: false, enabled: true, failureRate: 0 },
    ]);
    const node = s.pickNode({ idx: 0, kind: 'plain', text: 'hi' }, new Set(), 'a');
    expect(node?.id).toBe('b');
  });

  it('avoidNodeId allows reuse when no alternatives', () => {
    const s = new Scheduler(DEFAULT_SCHEDULER_CONFIG);
    s.setNodes([{ id: 'a', batch: true, maxChars: 100, adult: false, enabled: true, failureRate: 0 }]);
    const node = s.pickNode({ idx: 0, kind: 'plain', text: 'hi' }, new Set(), 'a');
    expect(node?.id).toBe('a');
  });

  it('recordFailure supports custom cooldown', () => {
    const s = new Scheduler({ ...DEFAULT_SCHEDULER_CONFIG, cooldownMs: 100000 });
    s.setNodes([{ id: 'a', batch: true, maxChars: 100, adult: false, enabled: true, failureRate: 0 }]);
    s.recordFailure('a', 'rate', 30000);
    // still cooling down within 30s
    expect(s.pickNode({ idx: 0, kind: 'plain', text: 'hi' })).toBeNull();
  });

  it('round-robins across eligible nodes in priority order', () => {
    const s = new Scheduler(DEFAULT_SCHEDULER_CONFIG);
    const mk = (id: string, priority: number, enabled = true) => ({ id, priority, batch: true, maxChars: 100, adult: false, enabled, failureRate: 0 });
    s.setNodes([mk('a', 30), mk('b', 20), mk('c', 10), mk('off', 99, false)]);
    const picks = Array.from({ length: 6 }, () => s.pickNode({ idx: 0, kind: 'plain', text: 'hi' })?.id);
    expect(picks).toEqual(['a', 'b', 'c', 'a', 'b', 'c']);
  });

  it('pair cooldown blocks only that proxy+node combo, other proxies still pick the node', () => {
    const s = new Scheduler(DEFAULT_SCHEDULER_CONFIG);
    s.setNodes([{ id: 'a', batch: true, maxChars: 100, adult: false, enabled: true, failureRate: 0 }]);
    s.recordPairFailure('http://p1:8080', 'a', 'rate_limited', 60000);
    expect(s.isPairCoolingDown('http://p1:8080', 'a')).toBe(true);
    expect(s.isPairCoolingDown('http://p2:8080', 'a')).toBe(false);
    // 该代理下无可用节点；另一代理与无代理键（legacy 调用）仍可选
    expect(s.pickNode({ idx: 0, kind: 'plain', text: 'hi' }, new Set(), undefined, 'http://p1:8080')).toBeNull();
    expect(s.pickNode({ idx: 0, kind: 'plain', text: 'hi' }, new Set(), undefined, 'http://p2:8080')?.id).toBe('a');
    expect(s.pickNode({ idx: 0, kind: 'plain', text: 'hi' })?.id).toBe('a');
    // 组合成功清除冷却
    s.recordPairSuccess('http://p1:8080', 'a');
    expect(s.pickNode({ idx: 0, kind: 'plain', text: 'hi' }, new Set(), undefined, 'http://p1:8080')?.id).toBe('a');
  });

  it('maxConcurrent excludes capped node while alternatives exist, releases restore eligibility', () => {
    const s = new Scheduler(DEFAULT_SCHEDULER_CONFIG);
    s.setNodes([
      { id: 'a', priority: 30, batch: true, maxChars: 200, adult: false, enabled: true, failureRate: 0, maxConcurrent: 1 },
      { id: 'b', priority: 20, batch: true, maxChars: 100, adult: false, enabled: true, failureRate: 0 },
    ]);
    // 未达上限时高优先级 a 优先
    expect(s.pickNode({ idx: 0, kind: 'plain', text: 'hi' })?.id).toBe('a');
    s.acquireNode('a');
    expect(s.isNodeAtCap('a')).toBe(true);
    expect(s.nodeInFlight('a')).toBe(1);
    expect(s.pickNode({ idx: 0, kind: 'plain', text: 'hi' })?.id).toBe('b');
    s.releaseNode('a');
    expect(s.isNodeAtCap('a')).toBe(false);
    expect(s.nodeInFlight('a')).toBe(0);
    // 释放不为负
    s.releaseNode('a');
    expect(s.nodeInFlight('a')).toBe(0);
  });

  it('maxConcurrent soft fallback: all nodes capped still picks (no starvation)', () => {
    const s = new Scheduler(DEFAULT_SCHEDULER_CONFIG);
    s.setNodes([
      { id: 'a', priority: 30, batch: true, maxChars: 100, adult: false, enabled: true, failureRate: 0, maxConcurrent: 1 },
      { id: 'b', priority: 20, batch: true, maxChars: 100, adult: false, enabled: true, failureRate: 0, maxConcurrent: 1 },
    ]);
    s.acquireNode('a');
    s.acquireNode('b');
    const picked = s.pickNode({ idx: 0, kind: 'plain', text: 'hi' });
    expect(picked?.id).toBe('a');
  });

  it('pair failure defaults to pairCooldownMs=60000 and direct (null proxy) key works', () => {
    const s = new Scheduler(DEFAULT_SCHEDULER_CONFIG);
    s.setNodes([{ id: 'a', batch: true, maxChars: 100, adult: false, enabled: true, failureRate: 0 }]);
    s.recordPairFailure(null, 'a', 'rate_limited');
    expect(s.isPairCoolingDown(null, 'a')).toBe(true);
    expect(s.pickNode({ idx: 0, kind: 'plain', text: 'hi' }, new Set(), undefined, null)).toBeNull();
    expect(DEFAULT_SCHEDULER_CONFIG.pairCooldownMs).toBe(60000);
  });
});