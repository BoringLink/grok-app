/**
 * @vitest-environment jsdom
 */

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@/test/jsdomStubs";
import { ComposerModelMenu, placeModelFlyout } from "@/components/ComposerModelMenu";
import { MENU_AIM_INTENT_DELAY_MS } from "@/lib/menuAim";

const labels = {
  model: "Model",
  effort: "Effort",
  effortHigh: "High",
  effortMedium: "Medium",
  effortLow: "Low",
  modelSearchPlaceholder: "Search models",
  modelSearchEmpty: "No models",
  modelGroupOfficial: "Official",
};

const models = [
  { id: "grok-build-1", label: "Grok Build 1" },
  { id: "grok-build-2", label: "Grok Build 2" },
] as never;

let originalRect: typeof HTMLElement.prototype.getBoundingClientRect;

function rect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

function installModelLayout() {
  HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    if (this.classList.contains("cmm__pop--flyout-models")) {
      // 根据 style.left / style.right / top 还原浮层位置
      const top = Number.parseFloat(this.style.top) || 0;
      if (this.getAttribute("data-side") === "left") {
        const right = Number.parseFloat(this.style.right) || 0;
        return rect(window.innerWidth - right - 220, top, 220, 200);
      }
      const left = Number.parseFloat(this.style.left) || 480;
      return rect(left, top, 220, 200);
    }
    if (this.classList.contains("cmm__row")) {
      // 触发器位于 (200, 400, 280, 40)，hub 行在上方
      return rect(200, 396, 280, 32);
    }
    if (this.classList.contains("cmm__pop--model")) {
      return rect(200, 300, 280, 140);
    }
    return originalRect.call(this);
  };
}

beforeEach(() => {
  originalRect = HTMLElement.prototype.getBoundingClientRect;
  installModelLayout();
  window.innerWidth = 1024;
  window.innerHeight = 768;
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  HTMLElement.prototype.getBoundingClientRect = originalRect;
});

describe("ComposerModelMenu — Menu Aim on model flyout", () => {
  it("opens on hover and stays open along the diagonal corridor, closing once outside the safe zone", () => {
    vi.useFakeTimers();
    // 返回非 async 配合 fake timers
    render(
      <ComposerModelMenu
        providerRoute={{ providerId: null }}
        modelId="grok-build-1"
        effort="high"
        models={models}
        efforts={[{ id: "high", label: "High" }]}
        labels={labels}
        onEffort={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Model" }));
    const row = document.querySelector<HTMLButtonElement>(".cmm__row")!;
    fireEvent.mouseEnter(row, { clientX: 380, clientY: 410 });
    expect(row.getAttribute("aria-expanded")).toBe("true");

    act(() => {
      vi.advanceTimersByTime(20);
    });
    const flyout = document.querySelector<HTMLElement>(".cmm__pop--flyout-models")!;
    expect(flyout).not.toBeNull();
    expect(flyout.getAttribute("data-side")).toBe("right");

    // flyout 位于 left≈488 (hub.right=480 + gap 8), top=396..596。
    // 顶点 A 在父行内 (380, 410)。斜穿父行右侧努力档位区域 (440, 455) —— 在 A→B/C 三角形内。
    fireEvent.mouseLeave(row, { clientX: 445, clientY: 425 });
    fireEvent.mouseMove(document.body, { clientX: 445, clientY: 455, bubbles: true });
    expect(row.getAttribute("aria-expanded")).toBe("true");

    // 继续进入子菜单面板 (500, 470)
    fireEvent.mouseMove(document.body, { clientX: 500, clientY: 470, bubbles: true });
    fireEvent.mouseEnter(flyout, { clientX: 500, clientY: 470 });
    act(() => {
      vi.advanceTimersByTime(1500);
    });
    expect(row.getAttribute("aria-expanded")).toBe("true");

    // 离开子菜单面板到下方空白区域 → 短意图延迟后关闭
    fireEvent.mouseLeave(flyout, { clientX: 420, clientY: 700 });
    fireEvent.mouseMove(document.body, { clientX: 420, clientY: 700, bubbles: true });
    act(() => {
      vi.advanceTimersByTime(MENU_AIM_INTENT_DELAY_MS + 30);
    });
    expect(row.getAttribute("aria-expanded")).toBe("false");
    expect(document.querySelector(".cmm__pop--flyout-models")).toBeNull();
  });

  it("preserves type-to-search and closes flyout on Escape before closing the hub", () => {
    render(
      <ComposerModelMenu
        providerRoute={{ providerId: null }}
        modelId="grok-build-1"
        effort="high"
        models={models}
        efforts={[{ id: "high", label: "High" }]}
        labels={labels}
        onEffort={vi.fn()}
      />,
    );
    const trigger = screen.getByRole("button", { name: "Model" });
    fireEvent.click(trigger);
    const row = document.querySelector<HTMLButtonElement>(".cmm__row")!;
    fireEvent.mouseEnter(row, { clientX: 300, clientY: 410 });
    expect(row.getAttribute("aria-expanded")).toBe("true");

    fireEvent.keyDown(document.body, { key: "g" });
    expect(screen.getByPlaceholderText("Search models")).toHaveProperty("value", "g");

    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(row.getAttribute("aria-expanded")).toBe("false");
    // Hub 仍然打开（仅关闭子菜单浮层）
    expect(screen.getByRole("slider", { name: "Effort" })).toBeTruthy();
  });

  it("keeps placeModelFlyout placement contract for left/right preference", () => {
    const hub = rect(200, 300, 280, 140);
    const row = rect(200, 396, 280, 32);
    const right = placeModelFlyout(hub, null, row);
    expect(right.side).toBe("right");
    expect(right.pos.left).toBe(488);

    window.innerWidth = 600;
    const flipped = placeModelFlyout(hub, null, row);
    expect(flipped.side).toBe("left");
    expect(Number(flipped.pos.right)).toBeGreaterThanOrEqual(0);
  });
});
