/**
 * Unified right-click / context menu (chat att-menu visual baseline).
 *
 * Solid surface, compact padding, optional leading icon, recursive flyout submenus.
 * Always portaled to document.body (flat siblings); closes on outside mousedown;
 * Escape closes the innermost open flyout first, then the root menu.
 *
 * Pointer movement between a parent row and its flyout follows Menu Aim (安全三角区 ABC).
 */

import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,  type CSSProperties,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { IconChevronRight } from "@/components/icons";
import {
  MenuAimGuard,
  isPointInRect,
  type AimSide,
} from "@/lib/menuAim";
import {
  findMenuShortcutItem,
  matchRowActionKey,
  type RowActionId,
} from "@/lib/rowActionShortcuts";

export type ContextMenuItem = {
  id?: string;
  label?: ReactNode;
  icon?: ReactNode;
  danger?: boolean;
  disabled?: boolean;
  /** Horizontal rule between groups (no label / action). */
  separator?: boolean;
  /** Trailing chord hint, e.g. `⌘ ⇧ E` / `⌘ D`. */
  shortcut?: string;
  /** List-row action this item runs when its chord is pressed. */
  shortcutAction?: RowActionId;
  /** Leaf action. Optional when `children` is set (submenu parent). */
  onClick?: () => void;
  /** Flyout submenu items (supports recursive nesting). When set, row acts as a parent (no close on click). */
  children?: ContextMenuItem[];
};

export type ContextMenuProps = {
  open: boolean;
  x: number;
  y: number;
  items: ContextMenuItem[];
  onClose: () => void;
  /** Extra rows after items (legacy ImageUi/VideoUi slot). */
  extra?: ReactNode;
  className?: string;
  /** Used to clamp position near viewport edges. */
  estimatedWidth?: number;
  estimatedHeight?: number;
};

function cx(...parts: Array<string | false | null | undefined>) {
  return parts.filter(Boolean).join(" ");
}

/** Clamp menu anchor so the panel stays in viewport. */
export function clampContextMenuPos(
  x: number,
  y: number,
  width = 200,
  height = 220,
  viewport?: { width: number; height: number },
): { left: number; top: number } {
  const vw =
    viewport?.width ??
    (typeof window !== "undefined" ? window.innerWidth : 1024);
  const vh =
    viewport?.height ??
    (typeof window !== "undefined" ? window.innerHeight : 768);
  const margin = 8;
  const maxW = Math.max(1, vw - margin * 2);
  const maxH = Math.max(1, Math.min(height, vh - margin * 2));
  const w = Math.min(width, maxW);
  return {
    left: Math.max(margin, Math.min(x, vw - w - margin)),
    top: Math.max(margin, Math.min(y, vh - maxH - margin)),
  };
}

const FLYOUT_GAP = 4;
/** Positioning estimate only — real width comes from content (max-content). */
const FLYOUT_EST_W = 160;
const FLYOUT_EST_H = 200;
const ROOT_Z_INDEX = 13000;

/** Stack of currently open ContextMenu instance tokens (top = last). */
const openContextMenuStack: symbol[] = [];

function pushOpenMenuToken(token: symbol): void {
  removeOpenMenuToken(token);
  openContextMenuStack.push(token);
}

function removeOpenMenuToken(token: symbol): void {
  const idx = openContextMenuStack.lastIndexOf(token);
  if (idx >= 0) openContextMenuStack.splice(idx, 1);
}

/**
 * 计算 flyout 位置并返回实际展开方向（右侧优先，放不下向左翻，再钳制进视口）。
 * 导出供测试直接验证边缘翻转与钳制行为。
 */
export function computeFlyoutStyle(
  anchor: DOMRect,
  panelW: number,
  panelH: number,
  depth = 1,
  viewport?: { width: number; height: number },
): { style: CSSProperties; side: AimSide } {
  const vw =
    viewport?.width ??
    (typeof window.innerWidth === "number" ? window.innerWidth : 1024);
  const vh =
    viewport?.height ??
    (typeof window.innerHeight === "number" ? window.innerHeight : 768);
  const margin = 8;
  const w = Math.max(1, Math.min(panelW, vw - margin * 2));
  const h = Math.max(1, Math.min(panelH, vh - margin * 2));

  let left = anchor.right + FLYOUT_GAP;
  if (left + w > vw - margin) {
    left = anchor.left - w - FLYOUT_GAP;
  }
  left = Math.max(margin, Math.min(left, Math.max(margin, vw - w - margin)));

  let top = anchor.top;
  if (top + h > vh - margin) {
    top = vh - h - margin;
  }
  top = Math.max(margin, top);

  const side: AimSide =
    left + w <= anchor.left + 2
      ? "left"
      : left >= anchor.right - 2
        ? "right"
        : left + w / 2 >= (anchor.left + anchor.right) / 2
          ? "right"
          : "left";

  return {
    style: {
      position: "fixed",
      left,
      top,
      width: "max-content",
      minWidth: 0,
      zIndex: ROOT_Z_INDEX + Math.max(1, depth),
    },
    side,
  };
}

type SubEntry = {
  itemId: string;
  anchorEl: HTMLElement;
};

function itemKey(item: ContextMenuItem, level: number, index: number): string {
  return item.id ?? `ctx-item-${level}-${index}`;
}

function visibleChildren(item: ContextMenuItem | undefined): ContextMenuItem[] {
  return (item?.children ?? []).filter(Boolean);
}

function hasItemChildren(item: ContextMenuItem): boolean {
  return !item.separator && (item.children?.length ?? 0) > 0;
}

function MenuShortcut({ shortcut }: { shortcut?: string }) {
  if (!shortcut) return null;
  return (
    <kbd className="menu-shortcut" aria-hidden>
      {shortcut}
    </kbd>
  );
}

/** Direct-child menu buttons in visual DOM order (skips separators and extra slot nodes). */
function enabledButtonsInPanel(panel: HTMLElement | null): HTMLButtonElement[] {
  if (!panel) return [];
  return Array.from(
    panel.querySelectorAll<HTMLButtonElement>(":scope > button.context-menu__item"),
  ).filter((btn) => !btn.disabled);
}

function focusEdgeButton(panel: HTMLElement | null, edge: "first" | "last"): boolean {
  const btns = enabledButtonsInPanel(panel);
  const target = edge === "first" ? btns[0] : btns[btns.length - 1];
  if (!target) return false;
  target.focus();
  return target === document.activeElement;
}

function ContextMenuFlyout({
  level,
  items,
  anchorEl,
  sideRef,
  onPositioned,
  onPanelEnter,
  onPanelLeave,
  registerPanel,
  children,
}: {
  level: number;
  items: ContextMenuItem[];
  anchorEl: HTMLElement;
  sideRef: { current: Map<number, AimSide> };
  onPositioned: (level: number, side: AimSide) => void;
  onPanelEnter: (level: number) => void;
  onPanelLeave: (level: number) => void;
  registerPanel: (level: number, el: HTMLDivElement | null) => void;
  children?: ReactNode;
}) {
  const flyoutRef = useRef<HTMLDivElement | null>(null);
  const [placement, setPlacement] = useState(() =>
    computeFlyoutStyle(
      anchorEl.getBoundingClientRect(),
      FLYOUT_EST_W,
      FLYOUT_EST_H,
      level,
    ),
  );

  const updatePos = useCallback(() => {
    const fr = flyoutRef.current?.getBoundingClientRect();
    const pw = Math.ceil(fr?.width ?? 0) || FLYOUT_EST_W;
    const ph = Math.ceil(fr?.height ?? 0) || FLYOUT_EST_H;
    const next = computeFlyoutStyle(
      anchorEl.getBoundingClientRect(),
      pw,
      ph,
      level,
    );
    setPlacement((prev) =>
      prev.style.left === next.style.left &&
      prev.style.top === next.style.top &&
      prev.side === next.side
        ? prev
        : next,
    );
  }, [anchorEl, level]);

  useLayoutEffect(() => {
    updatePos();
  }, [updatePos, items.length]);

  useLayoutEffect(() => {
    sideRef.current.set(level, placement.side);
    onPositioned(level, placement.side);
  }, [level, placement.side, sideRef, onPositioned]);

  useEffect(() => {
    window.addEventListener("resize", updatePos);
    return () => window.removeEventListener("resize", updatePos);
  }, [updatePos]);

  useEffect(() => {
    registerPanel(level, flyoutRef.current);
    return () => registerPanel(level, null);
  }, [level, registerPanel]);

  return createPortal(
    <div
      ref={flyoutRef}
      className="menu-panel context-menu context-menu--flyout att-menu"
      style={placement.style}
      role="menu"
      tabIndex={-1}
      data-menu-level={level}
      data-side={placement.side}
      onMouseDown={(e) => e.stopPropagation()}
      onMouseEnter={() => onPanelEnter(level)}
      onMouseLeave={() => onPanelLeave(level)}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      {children}
    </div>,
    document.body,
  );
}

export function ContextMenu({
  open,
  x,
  y,
  items,
  onClose,
  extra,
  className,
  estimatedWidth = 180,
  estimatedHeight = 240,
}: ContextMenuProps) {
  const menuId = useId();
  const menuTokenRef = useRef<symbol>(Symbol("context-menu"));
  const prevOpenRef = useRef(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState(() =>
    clampContextMenuPos(x, y, estimatedWidth, estimatedHeight),
  );
  /**
   * subStack[parentMenuLevel] 存在时，表示该层菜单的某行打开了下一层 flyout。
   * 长度为 N 表示 flyout level 1..N 打开。
   */
  const [subStack, setSubStack] = useState<SubEntry[]>([]);
  const subStackRef = useRef<SubEntry[]>(subStack);
  subStackRef.current = subStack;

  const panelsRef = useRef<Map<number, HTMLDivElement>>(new Map());
  const aimGuardsRef = useRef<Map<number, MenuAimGuard>>(new Map());
  const flyoutSideRef = useRef<Map<number, AimSide>>(new Map());
  const lastPointerRef = useRef<{ x: number; y: number } | null>(null);
  const focusTimerRef = useRef<number | null>(null);
  const clearFocusTimer = useCallback(() => {
    if (focusTimerRef.current != null) {
      window.clearTimeout(focusTimerRef.current);
      focusTimerRef.current = null;
    }
  }, []);

  const registerPanel = useCallback(
    (level: number, el: HTMLDivElement | null) => {
      if (level === 0) return;
      if (el) {
        panelsRef.current.set(level, el);
      } else {
        panelsRef.current.delete(level);
      }
    },
    [],
  );

  const disposeAimFromFlyoutLevel = useCallback((fromFlyoutLevel: number) => {
    for (const [lvl, guard] of Array.from(aimGuardsRef.current.entries())) {
      if (lvl >= fromFlyoutLevel) {
        guard.dispose();
        aimGuardsRef.current.delete(lvl);
      }
    }
  }, []);

  /** 关闭 flyout level >= level 的所有子菜单（保留 level 以下层级）。 */
  const closeFlyoutsFromLevel = useCallback(
    (level: number, opts?: { restoreFocus?: boolean }) => {
      clearFocusTimer();
      const safeLevel = Math.max(1, level);
      disposeAimFromFlyoutLevel(safeLevel);
      const parentLevel = safeLevel - 1;
      const anchorToFocus =
        opts?.restoreFocus === false
          ? null
          : subStackRef.current[parentLevel]?.anchorEl ?? null;
      setSubStack((prev) => prev.slice(0, parentLevel));
      if (anchorToFocus) {
        if (anchorToFocus.isConnected) {
          anchorToFocus.focus();
        } else {
          // 父行暂时断开（重渲染替换中）时延后一帧重试；仍失败则兜底聚焦父级面板，避免焦点掉到 body。
          focusTimerRef.current = window.setTimeout(() => {
            focusTimerRef.current = null;
            if (anchorToFocus.isConnected) {
              anchorToFocus.focus();
            } else {
              const panel = panelsRef.current.get(parentLevel);
              if (!focusEdgeButton(panel ?? null, "first")) panel?.focus();
            }
          }, 0);
        }
      }
    },
    [clearFocusTimer, disposeAimFromFlyoutLevel],
  );

  const closeAllSubmenus = useCallback(() => {
    clearFocusTimer();
    disposeAimFromFlyoutLevel(1);
    setSubStack([]);
  }, [clearFocusTimer, disposeAimFromFlyoutLevel]);

  /** 在父面板 level 中打开行 id 的子菜单（替换该层已有子菜单并截断更深层）。 */
  const openSubmenuAt = useCallback(
    (
      parentLevel: number,
      itemId: string,
      anchorEl: HTMLElement,
      opts?: { focusFirst?: boolean; focusLast?: boolean },
    ) => {
      clearFocusTimer();
      disposeAimFromFlyoutLevel(parentLevel + 2);
      setSubStack((prev) => [
        ...prev.slice(0, parentLevel),
        { itemId, anchorEl },
      ]);
      if (opts?.focusFirst || opts?.focusLast) {
        const targetFlyoutLevel = parentLevel + 1;
        const edge = opts.focusLast ? "last" : "first";
        focusTimerRef.current = window.setTimeout(() => {
          focusTimerRef.current = null;
          focusEdgeButton(panelsRef.current.get(targetFlyoutLevel) ?? null, edge);
        }, 0);
      }
    },
    [clearFocusTimer, disposeAimFromFlyoutLevel],
  );

  const onPositioned = useCallback(
    (level: number, _side: AimSide) => {
      aimGuardsRef.current.get(level)?.refresh();
    },
    [],
  );

  // 同步各 flyout level 的 MenuAimGuard：挂载/切换时 open，子菜单矩形变化时 refresh，消失时 dispose。
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (root) panelsRef.current.set(0, root);

    const openFlyoutLevels = new Set<number>();
    for (let parentLevel = 0; parentLevel < subStack.length; parentLevel += 1) {
      const entry = subStack[parentLevel]!;
      const flyoutLevel = parentLevel + 1;
      openFlyoutLevels.add(flyoutLevel);

      let guard = aimGuardsRef.current.get(flyoutLevel);
      if (!guard) {
        guard = new MenuAimGuard();
        aimGuardsRef.current.set(flyoutLevel, guard);
      }
      if (lastPointerRef.current) {
        guard.setPointer(lastPointerRef.current);
      }
      guard.open({
        token: entry.itemId,
        anchor: entry.anchorEl,
        parentPanel: () => panelsRef.current.get(parentLevel) ?? null,
        submenu: () => panelsRef.current.get(flyoutLevel) ?? null,
        side: flyoutSideRef.current.get(flyoutLevel) ?? "right",
        isExtraProtected: (p) => {
          // 更深层 flyout 仍在保护中，或指针已位于更深层 flyout 面板内 → 本层保持展开。
          for (const [deeperLevel, deeperGuard] of aimGuardsRef.current) {
            if (deeperLevel > flyoutLevel && deeperGuard.isProtecting()) {
              return true;
            }
          }
          for (const [panelLevel, panelEl] of panelsRef.current) {
            if (panelLevel > flyoutLevel && isPointInRect(p, panelEl.getBoundingClientRect())) {
              return true;
            }
          }
          return false;
        },
        onLeaveSafeZone: () => {
          closeFlyoutsFromLevel(flyoutLevel, { restoreFocus: false });
        },
      });
    }

    for (const [flyoutLevel, guard] of Array.from(aimGuardsRef.current.entries())) {
      if (!openFlyoutLevels.has(flyoutLevel)) {
        guard.dispose();
        aimGuardsRef.current.delete(flyoutLevel);
      }
    }
  }, [subStack, closeFlyoutsFromLevel]);

  // 卸载时释放全部 aim 守卫与定时器。
  useEffect(
    () => () => {
      disposeAimFromFlyoutLevel(1);
      clearFocusTimer();
    },
    [disposeAimFromFlyoutLevel, clearFocusTimer],
  );

  const activateRow = useCallback(
    (
      item: ContextMenuItem,
      parentLevel: number,
      id: string,
      el: HTMLElement,
    ) => {
      if (item.disabled) return;
      if (hasItemChildren(item)) {
        // 指针进入父行时已经展开子菜单，点击保持展开并聚焦首项，避免「hover 开、click 关」。
        openSubmenuAt(parentLevel, id, el, { focusFirst: true });
        return;
      }
      // 叶子项：先关闭整个菜单，再执行动作（动作若打开对话框/新菜单不会被本菜单抢焦点）。
      closeAllSubmenus();
      onClose();
      item.onClick?.();
    },
    [closeAllSubmenus, onClose, openSubmenuAt],
  );

  const handleRowMouseEnter = useCallback(
    (
      item: ContextMenuItem,
      parentLevel: number,
      id: string,
      el: HTMLElement,
      point?: { x: number; y: number },
    ) => {
      if (point) lastPointerRef.current = point;
      if (item.disabled) return;
      const currentChild = subStackRef.current[parentLevel];
      if (currentChild?.itemId === id) {
        // 重新进入当前已展开的父行：取消关闭意图并收起比它更深但非本行子树的 flyout。
        const guard = aimGuardsRef.current.get(parentLevel + 1);
        if (guard) guard.refresh();
        return;
      }

      const applySwitch = () => {
        if (hasItemChildren(item)) {
          openSubmenuAt(parentLevel, id, el);
        } else {
          // 叶子兄弟行：关闭由本层打开的 flyout（level = parentLevel + 1）及更深层。
          closeFlyoutsFromLevel(parentLevel + 1, { restoreFocus: false });
        }
      };

      // 当前父面板有打开的 flyout（位于 level = parentLevel + 1）时，先看指针是否在其安全三角区内。
      const parentFlyoutGuard = aimGuardsRef.current.get(parentLevel + 1);
      if (parentFlyoutGuard) {
        const intercepted = parentFlyoutGuard.interceptRowEnter(
          applySwitch,
          el,
          point,
        );
        if (intercepted) return;
      }
      applySwitch();
    },
    [closeFlyoutsFromLevel, openSubmenuAt],
  );

  const handlePanelEnter = useCallback(
    (panelLevel: number) => {
      for (const [lvl, guard] of aimGuardsRef.current.entries()) {
        if (lvl <= panelLevel) guard.enterSubmenu();
        // 指针在父面板内（含 padding / separator）：取消直接下一级 flyout 的关闭意图。
        else if (lvl === panelLevel + 1) guard.keepOpen();
      }
    },
    [],
  );

  const handlePanelLeave = useCallback(
    (flyoutLevel: number) => {
      const guard = aimGuardsRef.current.get(flyoutLevel);
      if (guard) {
        guard.leaveSubmenu();
        return;
      }
      closeFlyoutsFromLevel(flyoutLevel, { restoreFocus: false });
    },
    [closeFlyoutsFromLevel],
  );

  /**
   * 统一键盘导航（绑定在 window 捕获阶段）：
   * - Escape：先收起最深一级 flyout，无 flyout 时关闭根菜单；
   * - ArrowUp/Down/Home/End：在当前聚焦所在面板循环移动（焦点不在面板内时回退到最深 flyout，再回根面板）；
   * - ArrowRight：父行展开子菜单并聚焦首项；ArrowLeft：收起当前层并聚焦父行。
   */
  const handleMenuKeyDown = useCallback(
    (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      const rowAction = matchRowActionKey(e);
      if (!rowAction && (e.metaKey || e.ctrlKey || e.altKey)) return;
      // 多实例共存时只由栈顶菜单响应键盘，避免后台菜单抢走 Escape / 方向键。
      const token = menuTokenRef.current;
      const topToken = openContextMenuStack[openContextMenuStack.length - 1];
      if (topToken !== token) return;
      const stack = subStackRef.current;

      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        if (stack.length > 0) {
          closeFlyoutsFromLevel(stack.length, { restoreFocus: true });
        } else {
          onClose();
        }
        return;
      }

      const navKeys = new Set(["ArrowDown", "ArrowUp", "Home", "End", "ArrowLeft", "ArrowRight"]);
      if (!navKeys.has(e.key)) {
        const activeEl = document.activeElement as HTMLElement | null;
        if (
          activeEl &&
          (activeEl.tagName === "INPUT" ||
            activeEl.tagName === "TEXTAREA" ||
            activeEl.isContentEditable)
        ) {
          return;
        }
        const action = rowAction;
        if (!action) return;
        const visible: ContextMenuItem[] = [...items];
        let levelItems = items;
        for (let level = 0; level < stack.length; level++) {
          const frame = stack[level]!;
          const parent = levelItems.find(
            (it, i) => itemKey(it, level, i) === frame.itemId,
          );
          const kids = visibleChildren(parent);
          if (kids.length === 0) break;
          visible.push(...kids);
          levelItems = kids;
        }
        const hit = findMenuShortcutItem(visible, action);
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        if (!hit?.onClick) return;
        hit.onClick();
        onClose();
        return;
      }

      // 方向键仅在本菜单面板内（或菜单刚打开焦点落在 body 上）时接管；不抢占任何输入框/外部控件。
      const active = document.activeElement as HTMLElement | null;
      const ownPanel = active?.closest<HTMLElement>("[data-menu-level]");
      const inOwnMenu =
        Boolean(ownPanel && panelsRef.current.get(Number(ownPanel.dataset.menuLevel)) === ownPanel) ||
        Boolean(active && Array.from(panelsRef.current.values()).some((p) => p.contains(active)));
      if (!inOwnMenu) {
        const onBlankBody =
          active === document.body || active === document.documentElement || active === null;
        if (!onBlankBody) return;
      }
      if (active) {
        const tag = active.tagName;
        if (
          tag === "INPUT" ||
          tag === "TEXTAREA" ||
          tag === "SELECT" ||
          active.isContentEditable ||
          active.getAttribute("role") === "slider" ||
          active.getAttribute("role") === "listbox"
        ) {
          return;
        }
      }
      // 解析当前操作的面板层级：优先按 activeElement 所在面板；否则使用最深打开层。
      const activePanel = active?.closest<HTMLElement>("[data-menu-level]");
      let panelLevel = activePanel
        ? Number(activePanel.dataset.menuLevel)
        : stack.length > 0
          ? stack.length
          : 0;
      // ArrowLeft 在根面板（level 0）且无子菜单时不消费，允许宿主继续处理。
      if (e.key === "ArrowLeft") {
        if (panelLevel === 0) {
          if (stack.length > 0) {
            e.preventDefault();
            e.stopPropagation();
            closeFlyoutsFromLevel(stack.length, { restoreFocus: true });
          }
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        closeFlyoutsFromLevel(panelLevel, { restoreFocus: true });
        return;
      }

      const panel = panelsRef.current.get(panelLevel) ?? rootRef.current;
      if (!panel) return;
      // 兜底同步真实 panelLevel（activePanel 为根面板但焦点在 body 等情况）。
      panelLevel = Number(panel.dataset.menuLevel) || 0;
      const btns = Array.from(
        panel.querySelectorAll<HTMLButtonElement>(":scope > button.context-menu__item"),
      );
      const enabledBtns = btns.filter((b) => !b.disabled);
      const activeBtn =
        active && panel.contains(active)
          ? (btns.find((b) => b === active || b.contains(active)) ?? null)
          : null;
      const currentIdx = activeBtn ? btns.indexOf(activeBtn) : -1;

      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        e.stopPropagation();
        if (enabledBtns.length === 0) return;
        const delta = e.key === "ArrowDown" ? 1 : -1;
        let target: HTMLButtonElement | undefined;
        if (currentIdx < 0) {
          target = delta === 1 ? enabledBtns[0] : enabledBtns[enabledBtns.length - 1];
        } else {
          for (let step = 1; step <= btns.length; step += 1) {
            const nextIdx = (((currentIdx + delta * step) % btns.length) + btns.length) % btns.length;
            const candidate = btns[nextIdx];
            if (candidate && !candidate.disabled) {
              target = candidate;
              break;
            }
          }
        }
        if (target) {
          if (panelLevel < stack.length) {
            closeFlyoutsFromLevel(panelLevel + 1, { restoreFocus: false });
          }
          target.focus();
        }
        return;
      }

      if (e.key === "Home" || e.key === "End") {
        e.preventDefault();
        e.stopPropagation();
        if (panelLevel < stack.length) {
          closeFlyoutsFromLevel(panelLevel + 1, { restoreFocus: false });
        }
        focusEdgeButton(panel, e.key === "Home" ? "first" : "last");
        return;
      }

      if (e.key === "ArrowRight") {
        if (!activeBtn || activeBtn.disabled) return;
        if (activeBtn.dataset.menuHasChildren === "1") {
          e.preventDefault();
          e.stopPropagation();
          const key = activeBtn.dataset.menuItemKey ?? "";
          openSubmenuAt(panelLevel, key, activeBtn, { focusFirst: true });
        }
      }
    },
    [closeFlyoutsFromLevel, items, onClose, openSubmenuAt],
  );

  useLayoutEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;
    if (!open) return;
    setPos(clampContextMenuPos(x, y, estimatedWidth, estimatedHeight));
    // 仅当菜单从关闭变为打开时重置子菜单栈和焦点；已打开时父组件改 x/y 只平移位置，不中断 hover / Menu Aim。
    if (wasOpen) return;
    setSubStack([]);
    disposeAimFromFlyoutLevel(1);
    clearFocusTimer();
    focusTimerRef.current = window.setTimeout(() => {
      focusTimerRef.current = null;
      const root = rootRef.current;
      if (!root) return;
      if (root.contains(document.activeElement)) return;
      if (!focusEdgeButton(root, "first")) {
        root.focus();
      }
    }, 0);
    return () => clearFocusTimer();
  }, [open, x, y, estimatedWidth, estimatedHeight, clearFocusTimer, disposeAimFromFlyoutLevel]);

  // After paint, re-clamp using real menu size if available.
  useLayoutEffect(() => {
    if (!open || !rootRef.current) return;
    const rect = rootRef.current.getBoundingClientRect();
    setPos(
      clampContextMenuPos(
        x,
        y,
        Math.ceil(rect.width) || estimatedWidth,
        Math.ceil(rect.height) || estimatedHeight,
      ),
    );
  }, [open, x, y, items.length, estimatedWidth, estimatedHeight]);

  useEffect(() => {
    if (!open) {
      setSubStack([]);
      disposeAimFromFlyoutLevel(1);
      return;
    }
    const token = menuTokenRef.current;
    pushOpenMenuToken(token);

    const isInsideOwnPanels = (node: Node | null): boolean => {
      if (!node) return false;
      for (const panel of panelsRef.current.values()) {
        if (panel === node || panel.contains(node)) return true;
      }
      return Boolean(extra && rootRef.current && rootRef.current.contains(node));
    };

    const onDocMove = (e: MouseEvent) => {
      lastPointerRef.current = { x: e.clientX, y: e.clientY };
    };
    document.addEventListener("mousemove", onDocMove, true);
    const onDoc = (e: MouseEvent) => {
      const t = e.target as Node | null;
      // 只保留点击在自己面板（含全部 flyout）内不关闭；点击另一个 ContextMenu 会关闭本菜单。
      if (isInsideOwnPanels(t)) return;
      onClose();
    };
    // Defer so the opening contextmenu / click does not immediately dismiss.
    const timer = window.setTimeout(() => {
      document.addEventListener("mousedown", onDoc, true);
    }, 0);
    window.addEventListener("keydown", handleMenuKeyDown, true);
    return () => {
      removeOpenMenuToken(token);
      window.clearTimeout(timer);
      document.removeEventListener("mousedown", onDoc, true);
      document.removeEventListener("mousemove", onDocMove, true);
      window.removeEventListener("keydown", handleMenuKeyDown, true);
    };
  }, [open, onClose, handleMenuKeyDown, disposeAimFromFlyoutLevel, extra]);

  const renderPanelItems = useCallback(
    (panelItems: ContextMenuItem[], level: number) => {
      const openChild = subStack[level];
      const visible = panelItems.filter(Boolean);
      return visible.map((item, i) => {
        const id = itemKey(item, level, i);
        if (item.separator) {
          return (
            <div
              key={id}
              className="context-menu__sep open-loc-menu__sep"
              role="separator"
            />
          );
        }
        const hasChildren = hasItemChildren(item);
        const isSubOpen = openChild?.itemId === id && !item.disabled;

        if (hasChildren) {
          return (
            <button
              key={id}
              type="button"
              className={cx(
                "context-menu__item",
                "context-menu__item--submenu",
                "att-menu__item",
                isSubOpen && "is-open",
                item.danger && "is-danger",
              )}
              role="menuitem"
              aria-haspopup="menu"
              aria-expanded={isSubOpen}
              disabled={item.disabled}
              data-menu-item-key={id}
              data-menu-has-children="1"
              aria-keyshortcuts={item.shortcut}
              onClick={(e) => {
                activateRow(item, level, id, e.currentTarget);
              }}
              onMouseEnter={(e) => {
                handleRowMouseEnter(item, level, id, e.currentTarget, {
                  x: e.clientX,
                  y: e.clientY,
                });
              }}
            >
              {item.icon != null ? (
                <span className="context-menu__ico att-menu__ico" aria-hidden>
                  {item.icon}
                </span>
              ) : null}
              <span className="context-menu__label">{item.label}</span>
              <MenuShortcut shortcut={item.shortcut} />
              <IconChevronRight
                size={14}
                className="context-menu__sub-chev"
                aria-hidden
              />
            </button>
          );
        }

        return (
          <button
            key={id}
            type="button"
            className={cx(
              "context-menu__item",
              "att-menu__item",
              item.danger && "is-danger",
            )}
            role="menuitem"
            disabled={item.disabled}
            data-menu-item-key={id}
            aria-keyshortcuts={item.shortcut}
            onClick={(e) => {
              activateRow(item, level, id, e.currentTarget);
            }}
            onMouseEnter={(e) => {
              handleRowMouseEnter(item, level, id, e.currentTarget, {
                x: e.clientX,
                y: e.clientY,
              });
            }}
          >
            {item.icon != null ? (
              <span className="context-menu__ico att-menu__ico" aria-hidden>
                {item.icon}
              </span>
            ) : null}
            <span className="context-menu__label">{item.label}</span>
            <MenuShortcut shortcut={item.shortcut} />
          </button>
        );
      });
    },
    [subStack, activateRow, handleRowMouseEnter],
  );

  const renderLevel = (
    panelItems: ContextMenuItem[],
    level: number,
    anchorEl: HTMLElement | null,
  ): ReactNode => {
    const visible = panelItems.filter(Boolean);
    let childrenNodes: ReactNode = null;
    const openChild = subStack[level];
    if (openChild) {
      const owner = visible.find(
        (it, i) => itemKey(it, level, i) === openChild.itemId,
      );
      const childItems = visibleChildren(owner);
      if (owner && !owner.disabled && childItems.length > 0) {
        childrenNodes = renderLevel(childItems, level + 1, openChild.anchorEl);
      }
    }

    if (level === 0) {
      return (
        <Fragment key="ctx-root">
          <div
            ref={(el) => {
              rootRef.current = el;
              if (el) panelsRef.current.set(0, el);
              else panelsRef.current.delete(0);
            }}
            id={menuId}
            className={cx("menu-panel context-menu att-menu", className)}
            style={{ left: pos.left, top: pos.top, zIndex: ROOT_Z_INDEX }}
            role="menu"
            tabIndex={-1}
            data-menu-level={0}
            onMouseEnter={() => handlePanelEnter(0)}
            onMouseOver={(e) => {
              lastPointerRef.current = { x: e.clientX, y: e.clientY };
            }}
            onMouseDown={(e) => e.stopPropagation()}
            onContextMenu={(e) => {
              e.preventDefault();
              e.stopPropagation();
            }}
          >
            {renderPanelItems(visible, 0)}
            {extra}
          </div>
          {childrenNodes}
        </Fragment>
      );
    }

    if (!anchorEl) return null;
    return (
      <Fragment key={`ctx-flyout-${level}`}>
        <ContextMenuFlyout
          level={level}
          items={visible}
          anchorEl={anchorEl}
          sideRef={flyoutSideRef}
          onPositioned={onPositioned}
          onPanelEnter={handlePanelEnter}
          onPanelLeave={handlePanelLeave}
          registerPanel={registerPanel}
        >
          {renderPanelItems(visible, level)}
        </ContextMenuFlyout>
        {childrenNodes}
      </Fragment>
    );
  };

  if (!open || typeof document === "undefined") return null;

  return createPortal(
    renderLevel(items, 0, null),
    document.body,
  );
}
