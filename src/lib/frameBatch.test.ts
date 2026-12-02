import { describe, expect, it, vi } from "vitest";
import { createFrameBatcher } from "./frameBatch";

function manualBackend() {
  const frames = new Map<number, () => void>();
  let nextId = 0;
  let hidden = false;
  return {
    backend: {
      scheduler: {
        request(callback: () => void) {
          const id = ++nextId;
          frames.set(id, callback);
          return id;
        },
        cancel(id: number) {
          frames.delete(id);
        },
      },
      isHidden: () => hidden,
    },
    runFrame() {
      const callbacks = Array.from(frames.values());
      frames.clear();
      for (const callback of callbacks) callback();
    },
    setHidden(value: boolean) {
      hidden = value;
    },
    queuedFrames() {
      return frames.size;
    },
  };
}

describe("createFrameBatcher", () => {
  it("dedupes the same callback into one frame", () => {
    const harness = manualBackend();
    const batcher = createFrameBatcher(harness.backend);
    const callback = vi.fn();

    batcher.schedule(callback);
    batcher.schedule(callback);
    expect(batcher.pendingCount()).toBe(1);
    expect(harness.queuedFrames()).toBe(1);

    harness.runFrame();
    expect(callback).toHaveBeenCalledTimes(1);
    expect(batcher.pendingCount()).toBe(0);
  });

  it("runs independent callbacks in the same frame", () => {
    const harness = manualBackend();
    const batcher = createFrameBatcher(harness.backend);
    const first = vi.fn();
    const second = vi.fn();

    batcher.schedule(first);
    batcher.schedule(second);
    harness.runFrame();

    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
  });

  it("schedules a new frame after the previous one ran", () => {
    const harness = manualBackend();
    const batcher = createFrameBatcher(harness.backend);
    const callback = vi.fn();

    batcher.schedule(callback);
    harness.runFrame();
    batcher.schedule(callback);
    expect(harness.queuedFrames()).toBe(1);
    harness.runFrame();

    expect(callback).toHaveBeenCalledTimes(2);
  });

  it("holds work while hidden and flushes it into one frame on show", () => {
    const harness = manualBackend();
    const batcher = createFrameBatcher(harness.backend);
    const callback = vi.fn();
    harness.setHidden(true);

    batcher.schedule(callback);
    expect(harness.queuedFrames()).toBe(0);
    expect(batcher.pendingCount()).toBe(1);

    harness.setHidden(false);
    batcher.flush();
    expect(callback).toHaveBeenCalledTimes(1);
  });

  it("cancel drops a pending callback", () => {
    const harness = manualBackend();
    const batcher = createFrameBatcher(harness.backend);
    const callback = vi.fn();

    batcher.schedule(callback);
    batcher.cancel(callback);
    harness.runFrame();

    expect(callback).not.toHaveBeenCalled();
  });

  it("keeps running the frame when one callback throws", () => {
    const harness = manualBackend();
    const batcher = createFrameBatcher(harness.backend);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const after = vi.fn();

    batcher.schedule(() => {
      throw new Error("boom");
    });
    batcher.schedule(after);
    harness.runFrame();

    expect(after).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });
});
