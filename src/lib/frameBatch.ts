/**
 * 单帧批量调度：同一帧内合并多个脏标记，避免一处更新触发多次布局/绘制。
 *
 * 约定：
 * - 回调按引用去重；重复 `schedule` 同一个回调只会在本帧执行一次。
 * - 页面不可见（`document.hidden`）时不排帧，恢复可见时用最新状态补一帧。
 * - 回调用例异常只记录，不阻断同帧其他回调。
 */

export interface FrameScheduler {
  request(callback: () => void): number;
  cancel(id: number): void;
}

export interface FrameBatchBackend {
  scheduler: FrameScheduler;
  isHidden(): boolean;
}

export interface FrameBatcher {
  schedule(callback: () => void): void;
  cancel(callback: () => void): void;
  /** 立即执行全部待执行回调（用于可见性恢复、测试与卸载前冲刷）。 */
  flush(): void;
  pendingCount(): number;
}

export function createFrameBatcher(backend: FrameBatchBackend): FrameBatcher {
  const pending = new Set<() => void>();
  let frame: number | null = null;

  const flush = () => {
    if (frame != null) {
      backend.scheduler.cancel(frame);
      frame = null;
    }
    if (pending.size === 0) return;
    const callbacks = Array.from(pending);
    pending.clear();
    for (const callback of callbacks) {
      try {
        callback();
      } catch (error) {
        console.error("[frameBatch] frame callback failed", error);
      }
    }
  };

  const schedule = (callback: () => void) => {
    pending.add(callback);
    if (frame != null) return;
    // 隐藏窗口没有可见帧；保留 pending，恢复可见时统一冲刷。
    if (backend.isHidden()) return;
    frame = backend.scheduler.request(() => {
      frame = null;
      flush();
    });
  };

  return {
    schedule,
    cancel(callback) {
      pending.delete(callback);
    },
    flush,
    pendingCount() {
      return pending.size;
    },
  };
}

function defaultBackend(): FrameBatchBackend {
  const hasRaf =
    typeof window !== "undefined" &&
    typeof window.requestAnimationFrame === "function";
  return {
    scheduler: hasRaf
      ? {
          request: (callback) => window.requestAnimationFrame(callback),
          cancel: (id) => window.cancelAnimationFrame(id),
        }
      : {
          // 非浏览器环境（Node 测试、SSR）退化为宏任务，保持异步语义。
          request: (callback) => setTimeout(callback, 16) as unknown as number,
          cancel: (id) => clearTimeout(id),
        },
    isHidden: () =>
      typeof document !== "undefined" && document.hidden === true,
  };
}

const defaultBatcher = createFrameBatcher(defaultBackend());
let visibilityWired = false;

function wireVisibility(): void {
  if (visibilityWired || typeof document === "undefined") return;
  visibilityWired = true;
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) defaultBatcher.flush();
  });
}

export function scheduleFrame(callback: () => void): void {
  wireVisibility();
  defaultBatcher.schedule(callback);
}

export function cancelFrame(callback: () => void): void {
  defaultBatcher.cancel(callback);
}

export function flushFrames(): void {
  defaultBatcher.flush();
}

export function pendingFrameCount(): number {
  return defaultBatcher.pendingCount();
}
