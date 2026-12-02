import { describe, expect, it, vi } from "vitest";
import { createPaintThrottle } from "./streamPaintThrottle";

function manualTimers() {
  let now = 0;
  let nextId = 0;
  const scheduled = new Map<number, { at: number; callback: () => void }>();
  return {
    timers: {
      now: () => now,
      set(callback: () => void, ms: number) {
        const id = ++nextId;
        scheduled.set(id, { at: now + ms, callback });
        return id;
      },
      clear(handle: unknown) {
        scheduled.delete(handle as number);
      },
    },
    advance(ms: number) {
      now += ms;
      for (const [id, entry] of Array.from(scheduled.entries())) {
        if (entry.at <= now) {
          scheduled.delete(id);
          entry.callback();
        }
      }
    },
    pending() {
      return scheduled.size;
    },
  };
}

describe("createPaintThrottle", () => {
  it("commits the first push immediately (leading edge)", () => {
    const harness = manualTimers();
    const commit = vi.fn();
    const throttle = createPaintThrottle({
      intervalMs: 110,
      commit,
      timers: harness.timers,
    });

    throttle.push("a");

    expect(commit).toHaveBeenCalledWith("a");
    expect(harness.pending()).toBe(0);
  });

  it("keeps a bounded commit rate under high-frequency input", () => {
    const harness = manualTimers();
    const commit = vi.fn();
    const throttle = createPaintThrottle({
      intervalMs: 100,
      commit,
      timers: harness.timers,
    });

    // 每 10ms 到达一次，持续 500ms。旧实现在此期间不会提交任何新文本。
    for (let tick = 0; tick < 50; tick++) {
      throttle.push(`chunk-${tick}`);
      harness.advance(10);
    }

    expect(commit.mock.calls.length).toBeGreaterThan(1);
    expect(commit.mock.calls.length).toBeLessThanOrEqual(6);
    expect(commit).toHaveBeenLastCalledWith("chunk-49");
  });

  it("does not reset the trailing timer on every push", () => {
    const harness = manualTimers();
    const commit = vi.fn();
    const throttle = createPaintThrottle({
      intervalMs: 100,
      commit,
      timers: harness.timers,
    });

    throttle.push("first"); // 立即提交，窗口从此刻开始
    commit.mockClear();
    for (let tick = 0; tick < 9; tick++) {
      harness.advance(10);
      throttle.push(`tick-${tick}`);
    }
    expect(commit).not.toHaveBeenCalled();

    harness.advance(10); // 到达 100ms 窗口边界
    expect(commit).toHaveBeenCalledTimes(1);
    expect(commit).toHaveBeenCalledWith("tick-8");
  });

  it("flush commits the latest text immediately", () => {
    const harness = manualTimers();
    const commit = vi.fn();
    const throttle = createPaintThrottle({
      intervalMs: 200,
      commit,
      timers: harness.timers,
    });

    throttle.push("a");
    commit.mockClear();
    throttle.push("ab");
    throttle.flush();

    expect(commit).toHaveBeenCalledWith("ab");
    expect(harness.pending()).toBe(0);
  });

  it("follows an updated interval", () => {
    const harness = manualTimers();
    const commit = vi.fn();
    const throttle = createPaintThrottle({
      intervalMs: 100,
      commit,
      timers: harness.timers,
    });

    throttle.push("a");
    commit.mockClear();
    throttle.setIntervalMs(300);
    throttle.push("b");
    harness.advance(100);
    expect(commit).not.toHaveBeenCalled();
    harness.advance(200);
    expect(commit).toHaveBeenCalledWith("b");
  });

  it("reset drops pending text and cancels the timer", () => {
    const harness = manualTimers();
    const commit = vi.fn();
    const throttle = createPaintThrottle({
      intervalMs: 100,
      commit,
      timers: harness.timers,
    });

    throttle.push("a");
    commit.mockClear();
    throttle.push("b");
    throttle.reset();
    harness.advance(500);

    expect(commit).not.toHaveBeenCalled();
    expect(throttle.hasPending()).toBe(false);
  });
});
