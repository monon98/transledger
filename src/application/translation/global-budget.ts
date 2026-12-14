// 跨运行全局并发预算：所有翻译运行共享一个在飞批次计数与 FIFO 等待队列。
// 背景：每个运行各自一份 AIMD 爬坡与 worker 组，多任务同时运行时总在飞可达 N×上限，
// 内存总账无人管（512MB 内存上限曾硬杀进程）。本门控保证任意时刻全局在飞批次数
// 不超过实时上限（条目并发设置与代理可用数取较小者，设置变更即时生效）。
// 与各运行自身的 AIMD 串联使用：先过本运行爬坡，再过全局预算，最后认领批次。

export interface BudgetPressureSource {
  isPressured: () => boolean;
  subscribe: (cb: () => void) => unknown;
}

export interface GlobalBudgetSnapshot {
  globalInFlight: number;
  globalCap: number;
  waiting: number;
}

interface Waiter {
  taskId: string;
  grant: () => void;
}

export class GlobalBatchBudget {
  private inFlight = 0;
  private waiters: Waiter[] = [];

  constructor(
    private readonly capFn: () => number,
    private readonly onWait?: (info: { taskId: string; globalInFlight: number; globalCap: number; waiting: number }) => void,
    private readonly pressure?: BudgetPressureSource,
  ) {
    // 压力解除时复查队列（高压期间的等待者由此放行，无需等下一次 release）
    this.pressure?.subscribe(() => this.wake());
  }

  private capacity(): number {
    return Math.max(1, Math.floor(this.capFn()));
  }

  private pressuredNow(): boolean {
    return this.pressure?.isPressured() ?? false;
  }

  snapshot(): GlobalBudgetSnapshot {
    return { globalInFlight: this.inFlight, globalCap: this.capacity(), waiting: this.waiters.length };
  }

  // 申请一个全局在飞名额。队列非空时新申请必须排队尾（FIFO 防饿死）；
  // 高压期间不放行新名额（已在飞的批次不受影响地跑完）；排队期间轮询停止谓词，
  // 任务停止时立即放弃排队且不消耗名额。
  acquire(taskId: string, isStopped: () => boolean = () => false): Promise<boolean> {
    if (isStopped()) return Promise.resolve(false);
    if (this.waiters.length === 0 && this.inFlight < this.capacity() && !this.pressuredNow()) {
      this.inFlight++;
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      const timer = setInterval(() => {
        if (isStopped()) {
          const idx = this.waiters.findIndex((w) => w.grant === grant);
          if (idx >= 0) this.waiters.splice(idx, 1);
          clearInterval(timer);
          resolve(false);
        }
      }, 25);
      const grant = () => {
        clearInterval(timer);
        this.inFlight++;
        resolve(true);
      };
      this.waiters.push({ taskId, grant });
      this.onWait?.({ taskId, globalInFlight: this.inFlight, globalCap: this.capacity(), waiting: this.waiters.length });
      this.wake();
    });
  }

  release(): void {
    this.inFlight = Math.max(0, this.inFlight - 1);
    this.wake();
  }

  private wake(): void {
    while (this.waiters.length > 0 && this.inFlight < this.capacity() && !this.pressuredNow()) {
      const next = this.waiters.shift();
      if (!next) break;
      next.grant();
    }
  }
}
