import { afterEach, describe, expect, it, vi } from 'vitest';
import { RecurringPoller, RequestEpoch } from '../../../web/src/async-lifecycle.js';

describe('RequestEpoch', () => {
  it('仅最新 token 有效，非法化后旧请求不能再提交', () => {
    const epoch = new RequestEpoch();
    const first = epoch.next();
    const second = epoch.next();
    expect(first).not.toBe(second);
    expect(epoch.isCurrent(first)).toBe(false);
    expect(epoch.isCurrent(second)).toBe(true);
    epoch.invalidate();
    expect(epoch.isCurrent(second)).toBe(false);
    const third = epoch.next();
    expect(epoch.current).toBe(third);
  });
});

describe('RecurringPoller', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('条件不满足时跳过请求，但条件恢复后仍继续轮询', async () => {
    vi.useFakeTimers();
    let enabled = false;
    const poll = vi.fn();
    const poller = new RecurringPoller({ intervalMs: 100, shouldPoll: () => enabled, poll });
    poller.start();
    await vi.advanceTimersByTimeAsync(100);
    expect(poll).not.toHaveBeenCalled();
    enabled = true;
    await vi.advanceTimersByTimeAsync(100);
    expect(poll).toHaveBeenCalledTimes(1);
    poller.stop();
  });

  it('慢请求完成后才安排下一次，不重叠执行', async () => {
    vi.useFakeTimers();
    let release!: () => void;
    const poll = vi.fn(() => new Promise<void>((resolve) => { release = resolve; }));
    const poller = new RecurringPoller({ intervalMs: 100, shouldPoll: () => true, poll });
    poller.start();
    await vi.advanceTimersByTimeAsync(100);
    expect(poll).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(poll).toHaveBeenCalledTimes(1);
    release();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(99);
    expect(poll).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(poll).toHaveBeenCalledTimes(2);
    poller.stop();
  });

  it('失败后继续排期，stop 后在途请求返回也不会重启', async () => {
    vi.useFakeTimers();
    const poll = vi.fn().mockRejectedValueOnce(new Error('temporary')).mockResolvedValue(undefined);
    const poller = new RecurringPoller({ intervalMs: 100, shouldPoll: () => true, poll });
    poller.start();
    await vi.advanceTimersByTimeAsync(100);
    expect(poll).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(poll).toHaveBeenCalledTimes(2);
    poller.stop();
    await vi.advanceTimersByTimeAsync(1000);
    expect(poll).toHaveBeenCalledTimes(2);
  });
});
