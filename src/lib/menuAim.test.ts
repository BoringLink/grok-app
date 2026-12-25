/**
 * @vitest-environment jsdom
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MENU_AIM_GRACE_MS,
  MENU_AIM_INTENT_DELAY_MS,
  MenuAimGuard,
  isInMenuAimZone,
  isPointInRect,
  menuAimTriangle,
  pointInTriangle,
  resolveAimSide,
} from "./menuAim";

afterEach(() => {
  vi.useRealTimers();
});

function rect(left: number, top: number, width: number, height: number) {
  return { left, right: left + width, top, bottom: top + height };
}

function fakeEl(r: ReturnType<typeof rect>): HTMLElement {
  return {
    getBoundingClientRect: () => ({
      ...r,
      x: r.left,
      y: r.top,
      width: r.right - r.left,
      height: r.bottom - r.top,
      toJSON: () => ({}),
    }),
  } as unknown as HTMLElement;
}

function movePointer(x: number, y: number) {
  document.dispatchEvent(
    new MouseEvent("mousemove", { bubbles: true, clientX: x, clientY: y }),
  );
}

describe("pointInTriangle", () => {
  const a = { x: 0, y: 50 };
  const b = { x: 100, y: 0 };
  const c = { x: 100, y: 100 };

  it("detects interior points and vertices/edges", () => {
    expect(pointInTriangle({ x: 50, y: 50 }, a, b, c)).toBe(true);
    expect(pointInTriangle(a, a, b, c)).toBe(true);
    expect(pointInTriangle(b, a, b, c)).toBe(true);
    expect(pointInTriangle(c, a, b, c)).toBe(true);
    // 边 AB：y = 50 - 0.5x，取 x=40 → y=30
    expect(pointInTriangle({ x: 40, y: 30 }, a, b, c)).toBe(true);
    // 边 BC：x = 100
    expect(pointInTriangle({ x: 100, y: 50 }, a, b, c)).toBe(true);
  });

  it("rejects points outside and vertically beyond far-edge endpoints", () => {
    expect(pointInTriangle({ x: -10, y: 50 }, a, b, c)).toBe(false);
    expect(pointInTriangle({ x: 120, y: 50 }, a, b, c)).toBe(false);
    expect(pointInTriangle({ x: 40, y: 10 }, a, b, c)).toBe(false);
    expect(pointInTriangle({ x: 40, y: 95 }, a, b, c)).toBe(false);
    // 顶点 A 正下方属于父行兄弟区域而非走廊内部
    expect(pointInTriangle({ x: 5, y: 90 }, a, b, c)).toBe(false);
  });

  it("rejects degenerate zero-area or non-finite triangles", () => {
    expect(
      pointInTriangle({ x: 50, y: 50 }, { x: 0, y: 0 }, { x: 50, y: 50 }, { x: 100, y: 100 }),
    ).toBe(false);
    expect(
      pointInTriangle({ x: 1, y: 1 }, a, a, a),
    ).toBe(false);
    expect(
      pointInTriangle({ x: Number.NaN, y: 50 }, a, b, c),
    ).toBe(false);
  });
});

describe("menuAimTriangle / resolveAimSide / isInMenuAimZone", () => {
  it("uses left corners for side=right and right corners for side=left", () => {
    const sub = rect(200, 40, 180, 220);
    const a = { x: 190, y: 120 };
    expect(menuAimTriangle(a, sub, "right")).toEqual([
      a,
      { x: 200, y: 40 },
      { x: 200, y: 260 },
    ]);
    const leftSub = rect(0, 40, 180, 220);
    expect(menuAimTriangle(a, leftSub, "left")).toEqual([
      a,
      { x: 180, y: 40 },
      { x: 180, y: 260 },
    ]);
  });

  it("supports left-opening flyouts in isInMenuAimZone", () => {
    const parent = rect(200, 100, 160, 32);
    const sub = rect(20, 80, 176, 200);
    // A 默认为父行近侧边缘中点 (200, 116)，B=(196,80)、C=(196,280)
    expect(isInMenuAimZone({ x: 198, y: 120 }, parent, sub, "left")).toBe(true);
    expect(isInMenuAimZone({ x: 198, y: 300 }, parent, sub, "left")).toBe(false);
    expect(isInMenuAimZone({ x: 197, y: 120 }, parent, sub, "left", { x: 200, y: 116 })).toBe(true);
    // 兄弟行区域之外（下方 y=150 在 x=240 处，三角形在 x=196 附近有效，x=240 属于三角形内下方超出边界的点？）：
    // A=(200,116), B=(196,80), C=(196,280) 极窄，x=240 在子菜单 (20..196) 之外且不在三角形内。
    expect(isInMenuAimZone({ x: 240, y: 150 }, parent, sub, "left")).toBe(false);
  });

  it("resolves side from geometry including flipped or overlapping flyouts", () => {
    const parent = rect(200, 100, 160, 32);
    expect(resolveAimSide(parent, rect(364, 100, 180, 200), "left")).toBe("right");
    expect(resolveAimSide(parent, rect(16, 100, 180, 200), "right")).toBe("left");
    // 重叠时中心在右则视为向右
    expect(resolveAimSide(parent, rect(250, 100, 180, 200), "left")).toBe("right");
  });

  it("handles zero-gap / overlapping flyouts and zero-height far edge without false positives", () => {
    const touching = rect(260, 100, 180, 200);
    expect(isPointInRect({ x: 262, y: 120 }, touching)).toBe(true);
    // 退化：B 与 C 重合（高度 0）时不产生假三角
    const flat = rect(300, 100, 180, 0);
    expect(isInMenuAimZone({ x: 200, y: 100 }, null, flat, "right", { x: 260, y: 100 })).toBe(false);
    // 退化：子菜单完全覆盖顶点 A 时只命中子菜单本身
    const overlap = rect(150, 80, 180, 200);
    expect(isInMenuAimZone({ x: 50, y: 200 }, null, overlap, "right", { x: 160, y: 100 })).toBe(false);
  });
});

describe("MenuAimGuard lifecycle & timers", () => {
  const parent = rect(0, 100, 160, 32);
  const sub = rect(164, 80, 200, 240);

  function setup(extra?: Parameters<typeof MenuAimGuard.prototype.open>[0]["isExtraProtected"]) {
    vi.useFakeTimers();
    const onKeep = vi.fn();
    const onLeaveSafeZone = vi.fn();
    const guard = new MenuAimGuard({ graceMs: 300, intentDelayMs: 140 });
    guard.open({
      token: "sub-1",
      anchor: fakeEl(parent),
      submenu: fakeEl(sub),
      onKeep,
      onLeaveSafeZone,
      isExtraProtected: extra,
    });
    return { guard, onKeep, onLeaveSafeZone };
  }

  it("keeps the submenu open along a diagonal corridor inside triangle ABC", () => {
    const { guard, onKeep, onLeaveSafeZone } = setup();
    movePointer(100, 115); // 父行内
    movePointer(158, 115); // 接近父行右缘，冻结 A
    movePointer(210, 125); // 对角线走廊内
    movePointer(260, 135); // 走廊内
    vi.advanceTimersByTime(MENU_AIM_GRACE_MS + MENU_AIM_INTENT_DELAY_MS + 50);
    expect(onLeaveSafeZone).not.toHaveBeenCalled();
    expect(onKeep).toHaveBeenCalled();

    movePointer(200, 150); // 进入子菜单面板 (sub.left=164, sub.right=364)
    vi.advanceTimersByTime(2000);
    expect(onLeaveSafeZone).not.toHaveBeenCalled();
    guard.dispose();
  });

  it("schedules close after intent delay when leaving the safe zone toward outside", () => {
    const { guard, onLeaveSafeZone } = setup();
    movePointer(150, 115);
    movePointer(158, 115);
    movePointer(161, 118); // 仍在走廊内（sub.left=164，x=161 在父行与子菜单间隙）
    // 突然向下方区域外移动（远离走廊）
    movePointer(120, 300);
    expect(onLeaveSafeZone).not.toHaveBeenCalled();
    vi.advanceTimersByTime(MENU_AIM_INTENT_DELAY_MS - 10);
    expect(onLeaveSafeZone).not.toHaveBeenCalled();
    vi.advanceTimersByTime(20);
    expect(onLeaveSafeZone).toHaveBeenCalledTimes(1);
    guard.dispose();
  });

  it("releases protection immediately on entering the submenu and leaves normally afterwards", () => {
    const { guard, onLeaveSafeZone } = setup();
    movePointer(158, 115);
    // 移入子菜单面板
    movePointer(180, 200);
    expect(guard.isProtecting()).toBe(true);
    // 离开子菜单到空白区域（同时移出以离开时位置为顶点的保护扇形）
    movePointer(420, 400);
    guard.leaveSubmenu();
    expect(guard.isProtecting()).toBe(false);
    movePointer(80, 650);
    vi.advanceTimersByTime(MENU_AIM_INTENT_DELAY_MS + 20);
    expect(onLeaveSafeZone).toHaveBeenCalledTimes(1);
    guard.dispose();
  });

  it("intercepts sibling hover inside the triangle and defers switching until intent expires", () => {
    const { guard, onLeaveSafeZone } = setup();
    // 兄弟行（紧贴父行下方）：(0..160, 136..168)
    const rowRect = rect(0, 136, 160, 32);
    const rowEl = fakeEl(rowRect);
    const switchRow = vi.fn();

    movePointer(100, 115); // 父行内最后位置 A=(100, 115)
    // 斜向去子菜单（A(100,115), B(164,80), C(164,320)），经过 (130, 145)（在兄弟行矩形内且在三角形内）
    movePointer(130, 145);
    const intercepted = guard.interceptRowEnter(switchRow, rowEl);
    expect(intercepted).toBe(true);
    expect(switchRow).not.toHaveBeenCalled();

    // 指针持续停留在该兄弟行上 → grace 到期后切换到该行
    vi.advanceTimersByTime(MENU_AIM_GRACE_MS + MENU_AIM_INTENT_DELAY_MS + 30);
    expect(switchRow).toHaveBeenCalledTimes(1);
    expect(onLeaveSafeZone).not.toHaveBeenCalled();
    guard.dispose();
  });

  it("does not intercept vertical movement straight down into a sibling row (outside apex cone)", () => {
    const { guard } = setup();
    const rowEl = fakeEl(rect(0, 136, 160, 32));
    const switchRow = vi.fn();
    movePointer(100, 115); // A=(100, 115)
    // 直接从 x=100 竖直向下移入兄弟行（在 x=100 处三角形截面收敛于 y=115 一点）
    movePointer(100, 145);
    const intercepted = guard.interceptRowEnter(switchRow, rowEl);
    expect(intercepted).toBe(false);
    expect(switchRow).toHaveBeenCalledTimes(1);
    guard.dispose();
  });

  it("does not switch sibling on a transient pass-through toward the submenu", () => {
    const { guard } = setup();
    const rowEl = fakeEl(rect(0, 136, 160, 32));
    const switchRow = vi.fn();
    movePointer(150, 115);
    movePointer(158, 142);
    guard.interceptRowEnter(switchRow, rowEl);
    // 50ms 后继续斜向移动到子菜单内
    vi.advanceTimersByTime(50);
    movePointer(200, 140);
    vi.advanceTimersByTime(500);
    expect(switchRow).not.toHaveBeenCalled();
    guard.dispose();
  });

  it("switches immediately when pointer outside the triangle enters a sibling row", () => {
    const { guard } = setup();
    const switchRow = vi.fn();
    movePointer(100, 116);
    movePointer(100, 160); // 垂直向下离开父行，A 冻结在当前点或父行外
    // 确保在三角外：移到很远的左下方再到兄弟行
    movePointer(10, 500);
    guard.interceptRowEnter(switchRow, fakeEl(rect(0, 136, 160, 32)));
    // 若此刻 pointer 不在三角内则已立即执行，若恰在边界则 140ms 内执行
    vi.advanceTimersByTime(MENU_AIM_INTENT_DELAY_MS + 20);
    expect(switchRow).toHaveBeenCalledTimes(1);
    guard.dispose();
  });

  it("honours isExtraProtected for deeper child submenus", () => {
    let deepProtected = true;
    const { guard, onLeaveSafeZone } = setup(() => deepProtected);
    movePointer(158, 115);
    movePointer(80, 400); // 离开本层三角
    vi.advanceTimersByTime(MENU_AIM_INTENT_DELAY_MS + 50);
    expect(onLeaveSafeZone).not.toHaveBeenCalled();

    deepProtected = false;
    movePointer(85, 405);
    vi.advanceTimersByTime(MENU_AIM_INTENT_DELAY_MS + 50);
    expect(onLeaveSafeZone).toHaveBeenCalledTimes(1);
    guard.dispose();
  });

  it("cleans up document listeners and timers on reset and dispose", () => {
    const { guard, onLeaveSafeZone } = setup();
    movePointer(100, 115);
    guard.reset();
    const addSpy = vi.spyOn(document, "addEventListener");
    const removeSpy = vi.spyOn(document, "removeEventListener");
    guard.open({
      token: "again",
      anchor: fakeEl(parent),
      submenu: fakeEl(sub),
      onLeaveSafeZone,
    });
    expect(addSpy).toHaveBeenCalledWith("mousemove", expect.any(Function), true);
    guard.dispose();
    expect(removeSpy).toHaveBeenCalledWith("mousemove", expect.any(Function), true);
    movePointer(50, 400);
    vi.advanceTimersByTime(2000);
    expect(onLeaveSafeZone).not.toHaveBeenCalled();
    addSpy.mockRestore();
    removeSpy.mockRestore();
  });
});

describe("MenuAimGuard — stationary pointer & keyboard safety", () => {
  it("does not auto-close a newly opened flyout when pointer has not moved yet (hover opens then user stops)", () => {
    vi.useFakeTimers();
    const onLeaveSafeZone = vi.fn();
    const anchor = fakeEl(rect(20, 120, 200, 32));
    const submenu = fakeEl(rect(224, 120, 180, 160));
    const guard = new MenuAimGuard({}, document);
    // Guard constructed fresh (no document mousemove seen before open), as happens on first hover.
    guard.open({
      token: "item-1",
      anchor,
      submenu,
      onLeaveSafeZone,
    });
    vi.advanceTimersByTime(5000);
    expect(onLeaveSafeZone).not.toHaveBeenCalled();
    guard.dispose();
  });

  it("does not auto-close flyout when keyboard focus is inside the submenu and mouse never moves", () => {
    vi.useFakeTimers();
    const onLeaveSafeZone = vi.fn();
    const anchor = fakeEl(rect(20, 120, 200, 32));
    const subBtn = document.createElement("button");
    subBtn.textContent = "Child";
    const subWrap = fakeEl(rect(224, 120, 180, 160));
    // Wrap fake rect onto real DOM container so contains(activeElement) works.
    const container = document.createElement("div");
    container.appendChild(subBtn);
    container.getBoundingClientRect = subWrap.getBoundingClientRect;
    document.body.appendChild(container);
    subBtn.focus();

    const guard = new MenuAimGuard({}, document);
    guard.open({
      token: "kb",
      anchor,
      submenu: container,
      onLeaveSafeZone,
    });
    guard.leaveSubmenu();
    vi.advanceTimersByTime(5000);
    expect(onLeaveSafeZone).not.toHaveBeenCalled();
    guard.dispose();
    container.remove();
  });

  it("keeps submenu open while pointer stays inside parentPanel (including separators/padding)", () => {
    vi.useFakeTimers();
    const onLeaveSafeZone = vi.fn();
    const anchor = fakeEl(rect(20, 120, 200, 32));
    const parentPanel = fakeEl(rect(16, 100, 208, 400));
    const submenu = fakeEl(rect(224, 120, 180, 160));
    const guard = new MenuAimGuard({}, document);
    guard.open({
      token: "item-1",
      anchor,
      parentPanel,
      submenu,
      onLeaveSafeZone,
    });
    // Move to parent panel padding/separator outside the specific anchor row (x=50, y=170).
    movePointer(50, 170);
    vi.advanceTimersByTime(2000);
    expect(onLeaveSafeZone).not.toHaveBeenCalled();
    guard.dispose();
  });
});
