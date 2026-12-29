/**
 * @vitest-environment jsdom
 */

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ContextMenu, computeFlyoutStyle, type ContextMenuItem } from "./ContextMenu";
import { MENU_AIM_GRACE_MS, MENU_AIM_INTENT_DELAY_MS } from "@/lib/menuAim";

const ITEM_H = 32;
const PAD = 4;
const MENU_W = 200;

function rectOf(left: number, top: number, width: number, height: number): DOMRect {
  return {
    left,
    right: left + width,
    top,
    bottom: top + height,
    width,
    height,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

let restoreRectSpy: (() => void) | null = null;

/** Mock layout rects from DOM + inline fixed position so geometry & Menu Aim run on realistic numbers. */
function installLayoutRects() {
  const original = HTMLElement.prototype.getBoundingClientRect;
  HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    if (this.classList.contains("context-menu")) {
      const left = Number.parseFloat(this.style.left) || 0;
      const top = Number.parseFloat(this.style.top) || 0;
      const count = this.querySelectorAll(":scope > button.context-menu__item, :scope > div.context-menu__sep").length;
      const height = Math.max(40, count * ITEM_H + PAD * 2);
      return rectOf(left, top, MENU_W, height);
    }
    if (this.classList.contains("context-menu__item")) {
      const panel = this.closest<HTMLElement>(".context-menu");
      if (panel) {
        const pLeft = Number.parseFloat(panel.style.left) || 0;
        const pTop = Number.parseFloat(panel.style.top) || 0;
        const rows = Array.from(
          panel.querySelectorAll<HTMLElement>(":scope > .context-menu__item, :scope > .context-menu__sep"),
        );
        const idx = Math.max(0, rows.indexOf(this));
        return rectOf(pLeft + PAD, pTop + PAD + idx * ITEM_H, MENU_W - PAD * 2, ITEM_H);
      }
    }
    return original.call(this);
  };
  restoreRectSpy = () => {
    HTMLElement.prototype.getBoundingClientRect = original;
  };
}

function mouseMoveAt(x: number, y: number, target?: Element) {
  const el = target ?? document.body;
  fireEvent.mouseMove(el, { clientX: x, clientY: y, bubbles: true });
}

function hoverAt(el: Element, x: number, y: number) {
  fireEvent.mouseOver(el, { clientX: x, clientY: y, bubbles: true });
  fireEvent.mouseEnter(el, { clientX: x, clientY: y });
  fireEvent.mouseMove(el, { clientX: x, clientY: y, bubbles: true });
}

function leaveAt(el: Element, x: number, y: number) {
  fireEvent.mouseOut(el, { clientX: x, clientY: y, bubbles: true });
  fireEvent.mouseLeave(el, { clientX: x, clientY: y });
}

function Harness({
  items,
  open = true,
  x = 20,
  y = 100,
  onClose = vi.fn(),
}: {
  items: ContextMenuItem[];
  open?: boolean;
  x?: number;
  y?: number;
  onClose?: () => void;
}) {
  return <ContextMenu open={open} x={x} y={y} items={items} onClose={onClose} />;
}

beforeEach(() => {
  vi.useFakeTimers();
  installLayoutRects();
  window.innerWidth = 1024;
  window.innerHeight = 768;
});

afterEach(() => {
  cleanup();
  vi.runOnlyPendingTimers();
  vi.useRealTimers();
  restoreRectSpy?.();
  restoreRectSpy = null;
});

function baseItems(onDelete = vi.fn(), onExportPdf = vi.fn()): ContextMenuItem[] {
  return [
    { id: "new", label: "New file", onClick: vi.fn() },
    {
      id: "share",
      label: "Share",
      children: [
        { id: "copy", label: "Copy link", onClick: vi.fn() },
        { id: "send", label: "Send to", children: [{ id: "mail", label: "Email", onClick: vi.fn() }] },
      ],
    },
    {
      id: "export",
      label: "Export",
      children: [
        { id: "pdf", label: "PDF", onClick: onExportPdf },
        { id: "png", label: "PNG", onClick: vi.fn() },
      ],
    },
    { id: "delete", label: "Delete", danger: true, onClick: onDelete },
  ];
}

describe("ContextMenu — Menu Aim & cascading flyouts", () => {
  it("opens a flyout on parent hover with solid classes and closes on clicking flyout leaf", () => {
    const onClose = vi.fn();
    const onCopy = vi.fn();
    const items = baseItems();
    items[1] = {
      id: "share",
      label: "Share",
      children: [{ id: "copy", label: "Copy link", onClick: onCopy }],
    };
    render(<Harness items={items} onClose={onClose} />);

    const share = screen.getByRole("menuitem", { name: "Share" });
    hoverAt(share, 80, 148);

    const flyout = document.querySelector<HTMLElement>(".context-menu--flyout");
    expect(flyout).not.toBeNull();
    expect(share.getAttribute("aria-expanded")).toBe("true");
    expect(flyout!.className).toContain("menu-panel");
    expect(flyout!.className).toContain("context-menu");
    expect(flyout!.className).toContain("att-menu");
    expect(Number(flyout!.style.zIndex)).toBeGreaterThan(
      Number(document.querySelector<HTMLElement>(".context-menu:not(.context-menu--flyout)")!.style.zIndex),
    );

    // 点击当前父行本身不应把 hover 已打开的子菜单关掉
    fireEvent.click(share);
    expect(screen.getByRole("menuitem", { name: "Copy link" })).toBeTruthy();

    fireEvent.click(screen.getByRole("menuitem", { name: "Copy link" }));
    expect(onCopy).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("keeps the submenu open on a diagonal corridor move across a sibling row into the flyout", () => {
    render(<Harness items={baseItems()} />);

    const share = screen.getByRole("menuitem", { name: "Share" });
    const exportRow = screen.getByRole("menuitem", { name: "Export" });

    // 进入 Share 父行：A 记录为行内最后位置
    hoverAt(share, 120, 150);
    expect(document.querySelectorAll(".context-menu--flyout").length).toBe(1);

    // 斜穿 Export 兄弟行上方靠右区域：A=(120,150)，flyout left=220, top=136..208，走廊在 x=185 处 y≈137..188
    leaveAt(share, 180, 158);
    hoverAt(exportRow, 185, 178);
    expect(exportRow.getAttribute("aria-expanded")).toBe("false");
    expect(share.getAttribute("aria-expanded")).toBe("true");

    // 继续斜向移动进入子菜单面板内部（flyout left=220, top=136..208）
    leaveAt(exportRow, 205, 175);
    const flyout = document.querySelector<HTMLElement>(".context-menu--flyout")!;
    hoverAt(flyout, 260, 170);

    // 进入子菜单后解除保护：任意推进时间子菜单都保持展开，且不会因停留而关闭
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(document.querySelector(".context-menu--flyout")?.textContent).toContain("Copy link");
    expect(share.getAttribute("aria-expanded")).toBe("true");
  });

  it("switches immediately when entering a sibling outside the safe triangle", () => {
    render(<Harness items={baseItems()} />);
    const share = screen.getByRole("menuitem", { name: "Share" });
    const exportRow = screen.getByRole("menuitem", { name: "Export" });

    hoverAt(share, 120, 150);
    leaveAt(share, 60, 165);
    // 在父行靠左位置竖直下移到 Export（x=50 在三角形左侧外）
    hoverAt(exportRow, 50, 180);

    expect(exportRow.getAttribute("aria-expanded")).toBe("true");
    expect(share.getAttribute("aria-expanded")).toBe("false");
    const flyouts = document.querySelectorAll(".context-menu--flyout");
    expect(flyouts.length).toBe(1);
    expect(flyouts[0]!.textContent).toContain("PDF");
  });

  it("closes flyout after intent delay when moving outside the safe zone to blank space", () => {
    render(<Harness items={baseItems()} />);
    const share = screen.getByRole("menuitem", { name: "Share" });
    hoverAt(share, 100, 150);
    expect(document.querySelector(".context-menu--flyout")).not.toBeNull();

    leaveAt(share, 100, 170);
    // 移到远离父行和三角区的上方空白处 (50, 20)
    mouseMoveAt(50, 20);
    expect(document.querySelector(".context-menu--flyout")).not.toBeNull();
    act(() => {
      vi.advanceTimersByTime(MENU_AIM_INTENT_DELAY_MS + 30);
    });
    expect(document.querySelector(".context-menu--flyout")).toBeNull();
  });

  it("supports recursive nested flyouts with increasing z-index and per-level Escape/ArrowLeft", () => {
    const onClose = vi.fn();
    render(<Harness items={baseItems()} onClose={onClose} />);

    // 打开一级 Share → 二级 Send to → 三级 Email
    const share = screen.getByRole("menuitem", { name: "Share" });
    hoverAt(share, 80, 148);
    const send = screen.getByRole("menuitem", { name: "Send to" });
    expect(send.getAttribute("aria-haspopup")).toBe("menu");
    hoverAt(send, 250, 185);

    const flyouts = document.querySelectorAll<HTMLElement>(".context-menu--flyout");
    expect(flyouts.length).toBe(2);
    for (const f of flyouts) {
      expect(f.classList.contains("menu-panel")).toBe(true);
      expect(f.classList.contains("context-menu")).toBe(true);
      expect(f.classList.contains("att-menu")).toBe(true);
      expect(f.parentElement).toBe(document.body);
    }
    expect(Number(flyouts[1]!.style.zIndex)).toBeGreaterThan(Number(flyouts[0]!.style.zIndex));
    expect(screen.getByRole("menuitem", { name: "Email" })).toBeTruthy();

    // ArrowLeft 收起最深一层并把焦点交回父行 Send to
    fireEvent.keyDown(screen.getByRole("menuitem", { name: "Email" }), { key: "ArrowLeft" });
    expect(screen.queryByRole("menuitem", { name: "Email" })).toBeNull();
    expect(document.querySelectorAll(".context-menu--flyout").length).toBe(1);
    expect(document.activeElement).toBe(send);
    expect(onClose).not.toHaveBeenCalled();

    // Escape 先收起当前仍打开的一级子菜单，再次 Escape 才关闭整个菜单
    fireEvent.keyDown(document, { key: "Escape" });
    expect(document.querySelectorAll(".context-menu--flyout").length).toBe(0);
    expect(screen.getByRole("menuitem", { name: "Share" })).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("flips nested flyouts left near the right viewport edge", () => {
    window.innerWidth = 380;
    const placement = computeFlyoutStyle(rectOf(260, 100, 192, 32), 200, 120, 1, {
      width: 380,
      height: 768,
    });
    expect(placement.side).toBe("left");
    expect(Number(placement.style.left)).toBeLessThan(260);
    expect(Number(placement.style.left)).toBeGreaterThanOrEqual(8);
  });

  it("supports ArrowRight / ArrowUp / ArrowDown keyboard navigation wrapping and skipping disabled items", () => {
    const onNew = vi.fn();
    const items: ContextMenuItem[] = [
      { id: "a", label: "Alpha", onClick: onNew },
      { id: "disabled", label: "Disabled", disabled: true, onClick: vi.fn() },
      {
        id: "sub",
        label: "Sub",
        children: [
          { id: "d1", label: "Disabled child", disabled: true },
          { id: "c1", label: "Child one", onClick: vi.fn() },
          { id: "c2", label: "Child two", onClick: vi.fn() },
        ],
      },
      { id: "z", label: "Omega", onClick: vi.fn() },
    ];
    render(<Harness items={items} />);

    // 初始定时器聚焦首个可用项 Alpha
    act(() => {
      vi.advanceTimersByTime(10);
    });
    const alpha = screen.getByRole("menuitem", { name: "Alpha" });
    expect(document.activeElement).toBe(alpha);

    // ArrowDown 跳过 disabled 到 Sub
    fireEvent.keyDown(alpha, { key: "ArrowDown" });
    const sub = screen.getByRole("menuitem", { name: "Sub" });
    expect(document.activeElement).toBe(sub);

    // ArrowRight 展开并聚焦首个可用子项（跳过 Disabled child）
    fireEvent.keyDown(sub, { key: "ArrowRight" });
    act(() => {
      vi.advanceTimersByTime(10);
    });
    expect(sub.getAttribute("aria-expanded")).toBe("true");
    const childOne = screen.getByRole("menuitem", { name: "Child one" });
    expect(document.activeElement).toBe(childOne);

    // 子菜单内 ArrowDown 循环（c1 -> c2 -> c1）
    fireEvent.keyDown(childOne, { key: "ArrowDown" });
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Child two" }));
    fireEvent.keyDown(screen.getByRole("menuitem", { name: "Child two" }), { key: "ArrowDown" });
    expect(document.activeElement).toBe(childOne);

    // ArrowUp 从 c1 向上循环到 c2
    fireEvent.keyDown(childOne, { key: "ArrowUp" });
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Child two" }));

    // ArrowLeft 收起子菜单并回到 Sub
    fireEvent.keyDown(document.activeElement!, { key: "ArrowLeft" });
    expect(document.querySelector(".context-menu--flyout")).toBeNull();
    expect(document.activeElement).toBe(sub);
  });

  it("does not let Escape bubble to AppWorkbench document-capture Esc-stop handler", () => {
    const outer = vi.fn();
    // 与 src/app/AppWorkbench.tsx:1539 一致：挂在 document 捕获阶段。
    document.addEventListener("keydown", outer, true);
    try {
      const onClose = vi.fn();
      render(<Harness items={baseItems()} onClose={onClose} />);
      hoverAt(screen.getByRole("menuitem", { name: "Share" }), 80, 148);
      outer.mockClear();

      fireEvent.keyDown(document, { key: "Escape" });
      expect(onClose).not.toHaveBeenCalled();
      expect(document.querySelector(".context-menu--flyout")).toBeNull();
      expect(outer).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener("keydown", outer, true);
    }
  });

  it("does not steal arrow keys from an input in the extra slot", () => {
    render(
      <ContextMenu
        open
        x={20}
        y={100}
        items={baseItems()}
        onClose={() => undefined}
        extra={<input aria-label="Custom filter" type="text" />}
      />,
    );
    act(() => {
      vi.advanceTimersByTime(10);
    });
    const input = screen.getByLabelText("Custom filter");
    input.focus();
    expect(document.activeElement).toBe(input);
    fireEvent.keyDown(input, { key: "ArrowDown" });
    // 焦点仍在输入框内，没有被移到菜单项上
    expect(document.activeElement).toBe(input);
  });

  it("keeps open submenus when x/y changes while already open", () => {
    const view = render(<Harness items={baseItems()} x={20} y={100} />);
    const share = screen.getByRole("menuitem", { name: "Share" });
    hoverAt(share, 80, 148);
    expect(document.querySelector(".context-menu--flyout")).not.toBeNull();

    view.rerender(<Harness items={baseItems()} x={60} y={140} />);
    const root = document.querySelector<HTMLElement>('.context-menu[data-menu-level="0"]')!;
    expect(Number.parseFloat(root.style.left)).toBeGreaterThanOrEqual(20);
    expect(document.querySelector(".context-menu--flyout")).not.toBeNull();
    expect(share.getAttribute("aria-expanded")).toBe("true");
  });

  it("closes an older menu when clicking inside a second ContextMenu, and Escape only affects the top menu", () => {
    function TwoMenus({
      onCloseA,
      onCloseB,
    }: {
      onCloseA: () => void;
      onCloseB: () => void;
    }) {
      return (
        <>
          <ContextMenu open x={20} y={80} items={baseItems()} onClose={onCloseA} />
          <ContextMenu
            open
            x={400}
            y={200}
            items={[{ id: "b1", label: "Second item", onClick: vi.fn() }]}
            onClose={onCloseB}
          />
        </>
      );
    }
    const onCloseA = vi.fn();
    const onCloseB = vi.fn();
    render(<TwoMenus onCloseA={onCloseA} onCloseB={onCloseB} />);
    act(() => {
      vi.advanceTimersByTime(20);
    });

    // 两个菜单同时挂载时按 Escape：只由栈顶菜单 B 响应，A 不受影响
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(onCloseB).toHaveBeenCalledTimes(1);
    expect(onCloseA).not.toHaveBeenCalled();

    // 点击菜单 B 内部：菜单 A 收到外部 mousedown 关闭，菜单 B 保持打开
    const secondRow = screen.getByRole("menuitem", { name: "Second item" });
    fireEvent.mouseDown(secondRow);
    expect(onCloseA).toHaveBeenCalledTimes(1);
    expect(onCloseB).toHaveBeenCalledTimes(1);
  });

  it("does not steal arrow keys from page inputs outside the menu", () => {
    render(
      <>
        <input aria-label="Page search" type="text" />
        <ContextMenu open x={20} y={100} items={baseItems()} onClose={vi.fn()} />
      </>,
    );
    act(() => {
      vi.advanceTimersByTime(10);
    });
    const input = screen.getByLabelText("Page search");
    input.focus();
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(document.activeElement).toBe(input);
  });

  it("cleans up timers and listeners when closed or unmounted", () => {
    const onClose = vi.fn();
    const onPdf = vi.fn();
    const view = render(<Harness items={baseItems(vi.fn(), onPdf)} open onClose={onClose} />);
    const share = screen.getByRole("menuitem", { name: "Share" });
    hoverAt(share, 100, 150);
    leaveAt(share, 40, 20);
    mouseMoveAt(40, 10);

    view.rerender(<Harness items={baseItems(vi.fn(), onPdf)} open={false} onClose={onClose} />);
    expect(document.querySelector(".context-menu")).toBeNull();

    act(() => {
      vi.advanceTimersByTime(5000);
    });
    fireEvent.click(document.body);
    expect(onPdf).not.toHaveBeenCalled();

    const view2 = render(<Harness items={baseItems(vi.fn(), onPdf)} open onClose={onClose} />);
    hoverAt(screen.getByRole("menuitem", { name: "Share" }), 100, 150);
    view2.unmount();
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(document.querySelector(".context-menu--flyout")).toBeNull();
  });

  it("keeps flyout open when user hovers parent row and holds mouse completely still", () => {
    render(<Harness items={baseItems()} />);
    const share = screen.getByRole("menuitem", { name: "Share" });
    hoverAt(share, 120, 150);
    expect(document.querySelector(".context-menu--flyout")).not.toBeNull();
    act(() => {
      vi.advanceTimersByTime(MENU_AIM_GRACE_MS * 4);
    });
    expect(document.querySelector(".context-menu--flyout")).not.toBeNull();
    expect(share.getAttribute("aria-expanded")).toBe("true");
  });

  it("shows shortcut hints and activates the matching item", () => {
    const onDelete = vi.fn();
    const onClose = vi.fn();
    render(
      <Harness
        items={[
          {
            id: "archive",
            label: "Archive",
            shortcut: "⌘ ⇧ E",
            shortcutAction: "archive",
            onClick: vi.fn(),
          },
          {
            id: "delete",
            label: "Delete",
            shortcut: "⌘ D",
            shortcutAction: "delete",
            danger: true,
            onClick: onDelete,
          },
        ]}
        onClose={onClose}
      />,
    );
    expect(screen.getByText("⌘ ⇧ E")).toBeTruthy();
    expect(screen.getByText("⌘ D")).toBeTruthy();
    fireEvent.keyDown(window, { key: "d", code: "KeyD" });
    expect(onDelete).not.toHaveBeenCalled();
    fireEvent.keyDown(window, {
      key: "d",
      code: "KeyD",
      metaKey: true,
    });
    expect(onDelete).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("ignores a chord whose item is missing or disabled", () => {
    const onDelete = vi.fn();
    const onClose = vi.fn();
    const { rerender } = render(
      <Harness
        items={[
          {
            id: "archive",
            label: "Archive",
            shortcut: "⌘ ⇧ E",
            shortcutAction: "archive",
            onClick: vi.fn(),
          },
        ]}
        onClose={onClose}
      />,
    );
    fireEvent.keyDown(window, {
      key: "d",
      code: "KeyD",
      metaKey: true,
    });
    expect(onDelete).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    rerender(
      <Harness
        items={[
          {
            id: "delete",
            label: "Delete",
            shortcut: "⌘ D",
            shortcutAction: "delete",
            disabled: true,
            onClick: onDelete,
          },
        ]}
        onClose={onClose}
      />,
    );
    fireEvent.keyDown(window, {
      key: "d",
      code: "KeyD",
      metaKey: true,
    });
    expect(onDelete).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("keeps flyout open after keyboard ArrowRight opens it and focus moves into flyout", () => {
    render(<Harness items={baseItems()} />);
    const share = screen.getByRole("menuitem", { name: "Share" }) as HTMLButtonElement;
    share.focus();
    fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight" });
    expect(document.querySelector(".context-menu--flyout")).not.toBeNull();
    act(() => {
      vi.advanceTimersByTime(MENU_AIM_GRACE_MS * 4);
    });
    expect(document.querySelector(".context-menu--flyout")).not.toBeNull();
  });
});
