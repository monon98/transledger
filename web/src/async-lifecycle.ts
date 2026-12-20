/**
 * 前端异步生命周期基础能力：不依赖 DOM，页面与单测复用同一套序号/轮询语义。
 */

/**
 * 只允许最新一轮异步请求提交结果。每次发起 next()，离开页面或切换查询时 invalidate()；
 * 旧请求的序号随之失效，即使它更晚返回也不能覆盖新状态。
 */
export class RequestEpoch {
  private version = 0;

  get current(): number {
    return this.version;
  }

  next(): number {
    return ++this.version;
  }

  invalidate(): number {
    return ++this.version;
  }

  isCurrent(token: number): boolean {
    return token === this.version;
  }
}

export interface RecurringPollerOptions {
  intervalMs: number;
  shouldPoll: () => boolean;
  poll: () => unknown;
}

/**
 * 串行兜底轮询：上一次 poll 完成（含失败）后才安排下一次，避免慢请求重叠。
 * 条件不满足时只跳过请求，不停止计时；stop 后旧异步回调也不会重新排期。
 */
export class RecurringPoller {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = true;
  private generation = 0;

  constructor(private readonly options: RecurringPollerOptions) {}

  start(delay = this.options.intervalMs): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.arm(delay);
  }

  stop(): void {
    this.stopped = true;
    this.generation++;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private arm(delay: number): void {
    if (this.stopped || this.timer) return;
    const generation = this.generation;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.tick(generation);
    }, Math.max(0, delay));
  }

  private async tick(generation: number): Promise<void> {
    if (this.stopped || generation !== this.generation) return;
    try {
      if (this.options.shouldPoll()) await this.options.poll();
    } catch {
      // 页面负责把请求错误展示给用户；兜底轮询不能因一次失败永久停摆。
    } finally {
      if (!this.stopped && generation === this.generation) {
        this.arm(this.options.intervalMs);
      }
    }
  }
}
