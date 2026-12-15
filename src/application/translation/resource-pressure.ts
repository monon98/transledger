// 资源压力采样器：以内存上限基准的百分比三级判定（低/中/高）+ 事件循环延迟。
// 背景：原爬坡只看批次成败、只涨不看资源，CPU/内存压满时仍递增，失败信号永远等不到
// （进程先被 PM2 按内存上限硬杀）。本采样器让放行与递增都能感知真实水位：
// - RSS 占比 >= pressurePct(默认80) 或事件循环 p95 延迟 >100ms 进入高压（滞后锁存）；
// - 跌破 releasePct(默认65) 且 p95 <50ms 才解除高压（防抖）；
// - >= holdPct(默认60) 或 p95 >50ms 为中压（爬坡不递增，但仍放行）。
// 状态变化通过 onTransition 回调落观测日志（resource pressure 事件），
// 后续按日志中各级别的频次/时长调整三个百分比阈值。

export type ResourceLevel = 'low' | 'medium' | 'high';

export interface ResourceSnapshot {
  level: ResourceLevel;
  pressured: boolean;
  rssMb: number;
  rssPct: number;
  loopP95Ms: number;
  limitMb: number;
}

export interface ResourceSample {
  rssBytes: number;
  loopDelayMs: number;
}

export interface ResourcePressureOptions {
  limitMb: number;
  pressurePct: number;
  releasePct: number;
  holdPct: number;
  loopHighMs?: number;
  loopMediumMs?: number;
  loopReleaseMs?: number;
  sample?: () => ResourceSample;
  intervalMs?: number;
  onTransition?: (snapshot: ResourceSnapshot) => void;
  onSample?: (snapshot: ResourceSnapshot) => void;
  /** 单 tick 漂移（事件循环停滞）阈值 ms，默认 3000：超过判停滞 episode 并触发 onStall（每 episode 一次，漂移回落至一半以下重新布防）。 */
  stallMs?: number;
  onStall?: (snapshot: ResourceSnapshot, driftMs: number) => void;
}

const LOOP_SAMPLE_WINDOW = 50;

export class ResourcePressureMonitor {
  private readonly limitBytes: number;
  private readonly loopHighMs: number;
  private readonly loopMediumMs: number;
  private readonly loopReleaseMs: number;
  private readonly intervalMs: number;
  private readonly stallMs: number;
  private stallActive = false;
  private loopSamples: number[] = [];
  private lastDriftMs = 0;
  private pressured = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private expectedTickAt = 0;
  private current: ResourceSnapshot;
  private readonly subscribers = new Set<() => void>();

  constructor(private readonly opts: ResourcePressureOptions) {
    this.limitBytes = opts.limitMb * 1024 * 1024;
    this.loopHighMs = opts.loopHighMs ?? 100;
    this.loopMediumMs = opts.loopMediumMs ?? 50;
    this.loopReleaseMs = opts.loopReleaseMs ?? this.loopMediumMs;
    this.intervalMs = opts.intervalMs ?? 200;
    this.stallMs = opts.stallMs ?? 3000;
    this.current = { level: 'low', pressured: false, rssMb: 0, rssPct: 0, loopP95Ms: 0, limitMb: opts.limitMb };
  }

  start(): void {
    if (this.timer) return;
    this.expectedTickAt = Date.now() + this.intervalMs;
    this.timer = setInterval(() => {
      const now = Date.now();
      this.lastDriftMs = Math.max(0, now - this.expectedTickAt);
      this.expectedTickAt = now + this.intervalMs;
      this.sampleOnce();
    }, this.intervalMs);
    this.timer.unref?.();
    this.sampleOnce();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  snapshot(): ResourceSnapshot {
    return { ...this.current };
  }

  level(): ResourceLevel {
    return this.current.level;
  }

  isPressured(): boolean {
    return this.pressured;
  }

  subscribe(cb: () => void): () => void {
    this.subscribers.add(cb);
    return () => { this.subscribers.delete(cb); };
  }

  private loopP95(): number {
    const n = this.loopSamples.length;
    if (n === 0) return 0;
    const sorted = [...this.loopSamples].sort((a, b) => a - b);
    const idx = Math.max(0, Math.ceil(0.95 * n) - 1);
    return sorted[idx] ?? 0;
  }

  sampleOnce(): ResourceSnapshot {
    const s = this.opts.sample ? this.opts.sample() : { rssBytes: process.memoryUsage().rss, loopDelayMs: this.lastDriftMs };
    this.loopSamples.push(Math.max(0, s.loopDelayMs));
    if (this.loopSamples.length > LOOP_SAMPLE_WINDOW) this.loopSamples.shift();
    const rssPct = (s.rssBytes / this.limitBytes) * 100;
    const loopP95Ms = this.loopP95();
    const wasPressured = this.pressured;
    if (!this.pressured && (rssPct >= this.opts.pressurePct || loopP95Ms > this.loopHighMs)) {
      this.pressured = true;
    } else if (this.pressured && rssPct < this.opts.releasePct && loopP95Ms < this.loopReleaseMs) {
      this.pressured = false;
    }
    const level: ResourceLevel = this.pressured
      ? 'high'
      : rssPct >= this.opts.holdPct || loopP95Ms > this.loopMediumMs
        ? 'medium'
        : 'low';
    const prevLevel = this.current.level;
    this.current = {
      level,
      pressured: this.pressured,
      rssMb: Math.round((s.rssBytes / (1024 * 1024)) * 10) / 10,
      rssPct: Math.round(rssPct * 10) / 10,
      loopP95Ms: Math.round(loopP95Ms),
      limitMb: this.opts.limitMb,
    };
    if (level !== prevLevel) this.opts.onTransition?.(this.snapshot());
    if (wasPressured && !this.pressured) {
      for (const cb of this.subscribers) cb();
    }
    // 停滞 episode：单 tick 漂移超阈值触发一次（同步阻塞期间采样本身停摆，漂移在恢复后首样本显现）；
    // 漂移回落至阈值一半以下重新布防，避免同一 episode 反复触发。
    const driftMs = Math.max(0, s.loopDelayMs);
    if (driftMs > this.stallMs && !this.stallActive) {
      this.stallActive = true;
      try { this.opts.onStall?.(this.snapshot(), driftMs); } catch { /* 留证失败不影响采样 */ }
    } else if (driftMs <= this.stallMs / 2) {
      this.stallActive = false;
    }
    this.opts.onSample?.(this.snapshot());
    return this.snapshot();
  }
}
