/**
 * 流式绘制的固定窗口 trailing throttle。
 *
 * 旧实现把 `setTimeout` 放在每次文本变化里重建，输入间隔小于窗口时计时器
 * 永远不到期，可见绘制没有上界。这里改为：
 * - 窗口开始时只排一次计时器，后续输入只更新 latest 文本，不重置计时器。
 * - 距上次提交已达窗口（leading）时立即提交，保证首块不必等一个窗口。
 * - `flush` 供 turn 结束/停止同步收尾。
 */

export interface PaintTimers {
  now(): number;
  set(callback: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export interface PaintThrottleOptions {
  intervalMs: number;
  commit(text: string): void;
  timers?: Partial<PaintTimers>;
}

export interface PaintThrottle {
  setIntervalMs(ms: number): void;
  push(text: string): void;
  /** 立即提交给定文本（缺省用最近一次 push 的文本）。 */
  flush(text?: string): void;
  /** 清空计时器与窗口状态，用于流结束或组件卸载。 */
  reset(): void;
  hasPending(): boolean;
}

const defaultTimers: PaintTimers = {
  now: () => Date.now(),
  set: (callback, ms) =>
    setTimeout(callback, ms) as unknown as ReturnType<typeof setTimeout>,
  clear: (handle) =>
    clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export function createPaintThrottle(
  options: PaintThrottleOptions,
): PaintThrottle {
  const timers: PaintTimers = { ...defaultTimers, ...options.timers };
  let intervalMs = Math.max(0, options.intervalMs);
  let latest = "";
  let pending = false;
  let timer: unknown = null;
  let lastCommitAt: number | null = null;

  const fire = () => {
    timer = null;
    if (!pending) return;
    pending = false;
    lastCommitAt = timers.now();
    options.commit(latest);
  };

  const schedule = (delay: number) => {
    timer = timers.set(fire, Math.max(0, delay));
  };

  return {
    setIntervalMs(ms) {
      intervalMs = Math.max(0, ms);
    },
    push(text) {
      latest = text;
      pending = true;
      if (timer != null) return;
      if (intervalMs <= 0) {
        fire();
        return;
      }
      const elapsed = lastCommitAt == null ? Infinity : timers.now() - lastCommitAt;
      if (elapsed >= intervalMs) {
        fire();
        return;
      }
      schedule(intervalMs - elapsed);
    },
    flush(text) {
      if (text !== undefined) latest = text;
      if (timer != null) {
        timers.clear(timer);
        timer = null;
      }
      pending = false;
      lastCommitAt = timers.now();
      options.commit(latest);
    },
    reset() {
      if (timer != null) {
        timers.clear(timer);
        timer = null;
      }
      pending = false;
      latest = "";
      lastCommitAt = null;
    },
    hasPending() {
      return pending;
    },
  };
}
