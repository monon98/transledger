import { describe, expect, it } from 'vitest';
import { Scheduler } from '../../../src/application/scheduler/scheduler.js';
import { DEFAULT_SCHEDULER_CONFIG } from '../../../src/application/scheduler/types.js';

function makeScheduler() {
  const s = new Scheduler(DEFAULT_SCHEDULER_CONFIG);
  s.setNodes([{ id: 'n1', batch: true, maxChars: 4000, adult: false, enabled: true, failureRate: 0 }]);
  return s;
}
const item = { idx: 0, kind: 'plain' as const, text: 'hello' };

describe('scheduler circuit (consolidated)', () => {
  it('opens after 3 consecutive failures and excludes the node', () => {
    const s = makeScheduler();
    s.recordFailure('n1', 'boom');
    expect(s.failureCount('n1')).toBe(1);
    expect(s.circuitState('n1')).not.toBe('OPEN');
    s.recordFailure('n1', 'boom');
    s.recordFailure('n1', 'boom');
    expect(s.circuitState('n1')).toBe('OPEN');
    expect(s.pickNode(item)).toBeNull();
  });

  it('explicit cooldown overrides escalation (quota style)', () => {
    const s = makeScheduler();
    s.recordFailure('n1', 'quota_exhausted', 12 * 60 * 60 * 1000);
    expect(s.failureCount('n1')).toBe(1);
    expect(s.pickNode(item)).toBeNull();
  });

  it('success resets count and closes the circuit', () => {
    const s = makeScheduler();
    s.recordFailure('n1', 'boom');
    s.recordFailure('n1', 'boom');
    s.recordFailure('n1', 'boom');
    expect(s.circuitState('n1')).toBe('OPEN');
    s.recordSuccess('n1');
    expect(s.failureCount('n1')).toBe(0);
    expect(s.circuitState('n1')).toBe('CLOSED');
    expect(s.pickNode(item)?.id).toBe('n1');
  });
});
