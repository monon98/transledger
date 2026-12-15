import { describe, expect, it } from 'vitest';
import { Scheduler } from '../../../src/application/scheduler/scheduler';
import { DEFAULT_SCHEDULER_CONFIG, type SchedulableNode } from '../../../src/application/scheduler/types';

function node(id: string, type: string, priority: number): SchedulableNode {
  return { id, type, enabled: true, priority, failureRate: 0, maxChars: 1000, batch: false, adult: false } as SchedulableNode;
}

describe('content routing by EntryKind (transient label)', () => {
  it('code kind preferentially picks local nodes', () => {
    const s = new Scheduler(DEFAULT_SCHEDULER_CONFIG);
    s.setNodes([node('free1', 'free', 100), node('local1', 'local', 1)]);
    const picked = s.pickNode({ idx: 0, kind: 'code', text: 'some_code_path' });
    expect(picked?.id).toBe('local1');
  });

  it('plain kind picks by normal priority order', () => {
    const s = new Scheduler(DEFAULT_SCHEDULER_CONFIG);
    s.setNodes([node('free1', 'free', 100), node('local1', 'local', 1)]);
    const picked = s.pickNode({ idx: 0, kind: 'plain', text: 'hello world' });
    expect(picked?.id).toBe('free1');
  });

  it('adult item preferentially picks adult-capable nodes', () => {
    const s = new Scheduler(DEFAULT_SCHEDULER_CONFIG);
    const plain = node('free1', 'free', 100);
    const adultNode = { ...node('local1', 'local', 1), adult: true };
    s.setNodes([plain, adultNode]);
    expect(s.pickNode({ idx: 0, kind: 'plain', text: 'x', adult: true })?.id).toBe('local1');
    const s2 = new Scheduler(DEFAULT_SCHEDULER_CONFIG);
    s2.setNodes([plain, adultNode]);
    expect(s2.pickNode({ idx: 1, kind: 'plain', text: 'y' })?.id).toBe('free1');
  });

  it('adult item falls back to full pool when no adult-capable node exists', () => {
    const s = new Scheduler(DEFAULT_SCHEDULER_CONFIG);
    s.setNodes([node('free1', 'free', 100), node('free2', 'free', 50)]);
    expect(s.pickNode({ idx: 0, kind: 'plain', text: 'x', adult: true })?.id).toBeTruthy();
  });

  it('code kind falls back to full pool when no local node exists', () => {
    const s = new Scheduler(DEFAULT_SCHEDULER_CONFIG);
    s.setNodes([node('free1', 'free', 100), node('free2', 'free', 50)]);
    const picked = s.pickNode({ idx: 0, kind: 'code', text: 'some_code_path' });
    expect(picked?.id).toBeTruthy();
  });
});
