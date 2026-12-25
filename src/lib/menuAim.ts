/**
 * Menu Aim（级联菜单安全三角区）几何与意图守卫。
 *
 * 用户从父行移向子菜单时，以「离开父行时的指针位置 A」和子菜单近侧上、下角 B/C
 * 构成不可见三角形：
 * - 指针在父行、子菜单或三角形 ABC 内 → 子菜单保持展开；
 * - 指针进入子菜单面板 → 解除三角区保护，由面板自身 hover 维持展开；
 * - 指针离开安全区 → 经短暂意图延迟后切换或关闭（延迟内回到安全区则恢复保护）。
 */

import { useEffect, useMemo, useRef, type RefObject } from "react";

export interface AimPoint {
  x: number;
  y: number;
}

export interface AimRect {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export type AimSide = "left" | "right";

/** 位置源：可直接传 DOM 元素 / rect 对象，也可传 getter（兼容延迟挂载的 portal 子菜单）。 */
export type AimRectSource =
  | { getBoundingClientRect(): DOMRect }
  | (() => { getBoundingClientRect(): DOMRect } | null)
  | null
  | undefined;

/** 指针在安全三角区内移动时持续续期的保护窗口上限（ms）。 */
export const MENU_AIM_GRACE_MS = 300;
/** 指针离开安全区后允许切换/关闭子菜单的意图延迟（ms）。 */
export const MENU_AIM_INTENT_DELAY_MS = 140;

const DEFAULT_EPSILON = 0.5;

/**
 * 判断点 p 是否在三角形 ABC 内（含边界，cross-product 符号法）。
 * 三点共线 / 重合 / 接近共线的零面积退化三角形不算有效安全区。
 */
export function pointInTriangle(
  p: AimPoint,
  a: AimPoint,
  b: AimPoint,
  c: AimPoint,
  epsilon = DEFAULT_EPSILON,
): boolean {
  if (![p.x, p.y, a.x, a.y, b.x, b.y, c.x, c.y].every(Number.isFinite)) {
    return false;
  }
  const cross = (u: AimPoint, v: AimPoint, w: AimPoint) =>
    (v.x - u.x) * (w.y - u.y) - (v.y - u.y) * (w.x - u.x);
  const area2 = Math.abs(cross(a, b, c));
  // 相对尺度阈值：剔除细线状退化三角形，同时保留正常的窄长三角。
  const span = Math.max(
    Math.hypot(b.x - a.x, b.y - a.y),
    Math.hypot(c.x - a.x, c.y - a.y),
    1,
  );
  if (area2 <= epsilon * span) {
    return false;
  }
  const d1 = cross(a, b, p);
  const d2 = cross(b, c, p);
  const d3 = cross(c, a, p);
  // 0.01 因子把跨度（px）折算成约百分之几跨度的垂直容差（400px 走廊约 ±4px 边界容差），
  // 避免斜向轨迹因 1~2px 像素取整抖动在斜边附近反复进出安全区。
  const eps = epsilon * span * 0.01;
  const hasNeg = d1 < -eps || d2 < -eps || d3 < -eps;
  const hasPos = d1 > eps || d2 > eps || d3 > eps;
  return !(hasNeg && hasPos);
}

/** 判断点是否落在矩形内（含边界）。 */
export function isPointInRect(
  p: AimPoint,
  rect: Pick<AimRect, "left" | "right" | "top" | "bottom"> | null | undefined,
): boolean {
  if (!rect) return false;
  return (
    Number.isFinite(p.x) &&
    Number.isFinite(p.y) &&
    p.x >= rect.left &&
    p.x <= rect.right &&
    p.y >= rect.top &&
    p.y <= rect.bottom
  );
}

function toAimRect(rect: DOMRect | AimRect): AimRect {
  return {
    left: Math.min(rect.left, rect.right),
    right: Math.max(rect.left, rect.right),
    top: Math.min(rect.top, rect.bottom),
    bottom: Math.max(rect.top, rect.bottom),
  };
}

function readRect(source: AimRectSource): AimRect | null {
  if (!source) return null;
  const el = typeof source === "function" ? source() : source;
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return toAimRect(r);
}

/**
 * 构建安全三角形顶点：A = 指针（离开父行时的位置），B/C = 子菜单近侧上、下角。
 * side="right"（向右展开）取子菜单左边（left/top 与 left/bottom）；
 * side="left"（向左展开）取子菜单右边（right/top 与 right/bottom）。
 */
export function menuAimTriangle(
  cursor: AimPoint,
  submenuRect: DOMRect | AimRect,
  side: AimSide,
): [AimPoint, AimPoint, AimPoint] {
  const r = toAimRect(submenuRect);
  const nearX = side === "left" ? r.right : r.left;
  return [
    { x: cursor.x, y: cursor.y },
    { x: nearX, y: r.top },
    { x: nearX, y: r.bottom },
  ];
}

/**
 * 根据父子菜单矩形的实际位置推断子菜单在左侧还是右侧（处理视口翻转与钳制重叠）。
 */
export function resolveAimSide(
  parentRect: DOMRect | AimRect | null,
  submenuRect: DOMRect | AimRect,
  fallback: AimSide = "right",
): AimSide {
  if (!parentRect) return fallback;
  const anchor = toAimRect(parentRect);
  const sub = toAimRect(submenuRect);
  if (sub.left >= anchor.right - 1) return "right";
  if (sub.right <= anchor.left + 1) return "left";
  // 子菜单因视口边缘钳制与父行水平重叠时，按重叠中心偏向判断展开侧。
  const subCenter = (sub.left + sub.right) / 2;
  const anchorCenter = (anchor.left + anchor.right) / 2;
  if (Math.abs(subCenter - anchorCenter) > 1) {
    return subCenter >= anchorCenter ? "right" : "left";
  }
  return fallback;
}

/**
 * 判断指针是否位于 Menu Aim 保护区内（三角形 ABC 内，或父行/子菜单矩形内）。
 * 重叠或贴合的退化情形由矩形命中兜底；零面积三角形不会扩大保护区。
 */
export function isInMenuAimZone(
  cursor: AimPoint,
  parentItemRect: DOMRect | AimRect | null,
  submenuRect: DOMRect | AimRect | null,
  side: AimSide,
  apex?: AimPoint | null,
): boolean {
  if (isPointInRect(cursor, parentItemRect) || isPointInRect(cursor, submenuRect)) {
    return true;
  }
  if (!submenuRect) return false;
  // 未显式传入离开点 A 时，默认取父行近侧边缘中点，保证 cursor 不会天然等于顶点 A。
  const anchor = parentItemRect ? toAimRect(parentItemRect) : null;
  const a: AimPoint = apex ?? (anchor
    ? {
        x: side === "left" ? anchor.left : anchor.right,
        y: (anchor.top + anchor.bottom) / 2,
      }
    : cursor);
  // 顶点子菜单已在内部（例如视口钳制后重叠）时由子菜单矩形自身接管；贴边顶点不算重叠。
  if (
    a.x > submenuRect.left + 2 &&
    a.x < submenuRect.right - 2 &&
    a.y > submenuRect.top + 2 &&
    a.y < submenuRect.bottom - 2
  ) {
    return false;
  }
  const [ta, tb, tc] = menuAimTriangle(a, submenuRect, side);
  return pointInTriangle(cursor, ta, tb, tc);
}

export interface MenuAimTarget {
  /** 当前子菜单的标识；相同 token 的重复 open 视为同步参数而非重新开启。 */
  token: unknown;
  anchor: AimRectSource;
  /** 父菜单整个面板区域（含分隔线/内边距）：指针在父面板内时子菜单保持展开。 */
  parentPanel?: AimRectSource;
  submenu: AimRectSource;
  /** 期望展开方向；子菜单已定位时优先按实际父子矩形关系判定。 */
  side?: AimSide;
  /** 额外保护判定（例如更深层已打开的子菜单正处于保护状态）。 */
  isExtraProtected?: (p: AimPoint) => boolean;
  /** 指针处于安全区内或子菜单内时回调（通常用于清除外部 close timer）。 */
  onKeep?: () => void;
  /** 指针确认离开安全区后回调（关闭或交给延迟切换逻辑）。 */
  onLeaveSafeZone: () => void;
}

export interface MenuAimOptions {
  graceMs?: number;
  intentDelayMs?: number;
}

/**
 * Menu Aim 状态机。活跃期间在 document 上以捕获阶段监听 mousemove，
 * 不依赖具体 DOM 节点的事件冒泡顺序（跨 portal、跨行边界均可靠）。
 */
export class MenuAimGuard {
  private readonly graceMs: number;
  private readonly intentDelayMs: number;
  private readonly doc: Document | null;
  private target: MenuAimTarget | null = null;
  private pointer: AimPoint | null = null;
  /** 离开父行时冻结的顶点 A（取父行内最后位置）；指针回到父行时跟随更新。 */
  private frozenApex: AimPoint | null = null;
  private lastInAnchor: AimPoint | null = null;
  private inSubmenu = false;
  private graceTimer: ReturnType<typeof setTimeout> | null = null;
  private intentTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingRow: { run: () => void; el: HTMLElement | null } | null = null;

  private readonly onDocMouseMove = (e: MouseEvent) => {
    this.pointer = { x: e.clientX, y: e.clientY };
    if (this.target) this.evaluate();
  };

  constructor(options: MenuAimOptions = {}, doc?: Document | null) {
    this.graceMs = Math.max(0, options.graceMs ?? MENU_AIM_GRACE_MS);
    this.intentDelayMs = Math.max(0, options.intentDelayMs ?? MENU_AIM_INTENT_DELAY_MS);
    this.doc =
      doc !== undefined
        ? doc
        : typeof document !== "undefined"
          ? document
          : null;
    // 持续记录最近指针位置（直到 dispose），首次打开菜单时也能取到真实光标坐标。
    this.attach();
  }

  /** 由 hover/click 事件直接同步当前指针位置（首次打开时 document 尚未收到过 mousemove）。 */
  setPointer(point: AimPoint): void {
    this.pointer = { x: point.x, y: point.y };
    this.attach();
  }

  /** 开启或同步当前保护目标。token 不变时保留冻结的顶点 A 和进行中的定时器。 */
  open(target: MenuAimTarget): void {
    const sameToken = this.target !== null && this.target.token === target.token;
    this.target = target;
    this.attach();
    if (!sameToken) {
      this.clearTimers();
      this.pendingRow = null;
      this.frozenApex = null;
      this.lastInAnchor = null;
      this.inSubmenu = false;
      const p = this.pointer;
      const anchorRect = readRect(target.anchor);
      if (p && anchorRect && isPointInRect(p, anchorRect)) {
        this.lastInAnchor = p;
        this.frozenApex = p;
      }
      if (this.isPointerInSubmenu() || this.isFocusInSubmenu()) {
        this.inSubmenu = this.isPointerInSubmenu();
        target.onKeep?.();
      } else if (this.graceMs > 0 && p !== null) {
        this.startGrace();
      }
      return;
    }
    // 同 token 同步：仅更新闭包/引用，若 flyout 刚开始没有矩形而现在已挂载则补评估一次。
    if (this.intentTimer === null && this.graceTimer === null) {
      this.evaluate();
    }
  }

  /** 立即重新评估当前指针（例如子菜单重定位后）。 */
  refresh(): void {
    if (this.target) this.evaluate();
  }

  /** 取消待关闭意图并保持当前子菜单打开（如行 onFocus / onClick / 回到父行）。 */
  keepOpen(): void {
    this.clearTimers();
    this.pendingRow = null;
    this.target?.onKeep?.();
  }

  /** 进入子菜单面板：解除三角区保护，子菜单靠自身 hover 保持。 */
  enterSubmenu(): void {
    this.inSubmenu = true;
    this.pendingRow = null;
    this.clearTimers();
    this.frozenApex = null;
    this.target?.onKeep?.();
  }

  /** 离开子菜单面板：清掉保护窗口并进入短意图延迟；随后的 mousemove 会按新位置改判三角区或父行。 */
  leaveSubmenu(): void {
    this.inSubmenu = false;
    this.clearTimers();
    this.pendingRow = null;
    this.frozenApex = this.pointer ? { ...this.pointer } : null;
    if (this.target && !this.isFocusInSubmenu()) {
      this.startIntent();
    } else {
      this.target?.onKeep?.();
    }
  }

  /**
   * 离开父行或宿主面板区域（如 .cmm__stage）：若指针位于安全三角区内则继续保护，
   * 否则立即进入短意图延迟关闭。
   */
  leaveAnchorArea(): void {
    if (!this.target) return;
    this.evaluate();
  }

  /**
   * 行 onMouseEnter 时调用：
   * - 指针在三角区内：拦截立即切换、记录候选行并开启 grace 保护（继续移动则持续保持）；
   * - 指针在三角区外（或已在子菜单/父行内）：立即执行 run，返回 false。
   */
  interceptRowEnter(
    run: () => void,
    rowEl?: HTMLElement | null,
    point?: AimPoint | null,
  ): boolean {
    if (point) this.pointer = { x: point.x, y: point.y };
    const target = this.target;
    if (!target) {
      run();
      return false;
    }
    const p = this.pointer;
    if (!p || this.inSubmenu || this.isPointerInSubmenu()) {
      this.pendingRow = null;
      return false;
    }
    const anchorRect = readRect(target.anchor);
    if (anchorRect && isPointInRect(p, anchorRect)) {
      return false;
    }
    if (!this.frozenApex) {
      this.frozenApex = this.computeLeaveApex(p, anchorRect);
    }
    if (this.isInsideTriangle(p, target)) {
      this.pendingRow = { run, el: rowEl ?? null };
      this.clearIntentTimer();
      this.startGrace();
      target.onKeep?.();
      return true;
    }
    this.clearTimers();
    this.pendingRow = null;
    run();
    return false;
  }

  /** 当前是否处于安全保护中（子菜单内、grace 保护窗口内，或指针仍在父行内）。 */
  isProtecting(): boolean {
    if (!this.target) return false;
    if (this.inSubmenu || this.graceTimer !== null) return true;
    const p = this.pointer;
    return Boolean(
      p &&
        this.target.anchor &&
        isPointInRect(p, readRect(this.target.anchor)),
    );
  }

  /** 关闭保护并清理全部定时器（不影响调用方的开关状态；dispose 才会移除 document 监听）。 */
  reset(): void {
    this.clearTimers();
    this.target = null;
    this.pendingRow = null;
    this.frozenApex = null;
    this.lastInAnchor = null;
    this.inSubmenu = false;
  }

  dispose(): void {
    this.reset();
    this.pointer = null;
    this.detach();
  }

  private evaluate(): void {
    const target = this.target;
    if (!target) return;

    // 键盘打开（ArrowRight / 点击后 focusFirst）时焦点在子菜单内：绝不能因鼠标未移动而自动关闭。
    if (this.isFocusInSubmenu()) {
      this.pendingRow = null;
      this.clearTimers();
      target.onKeep?.();
      return;
    }

    const p = this.pointer;
    if (!p) return;

    // 1. 子菜单面板内 → 解除保护，子菜单靠自身 hover 保持。
    if (this.inSubmenu || this.isPointerInSubmenu()) {
      this.inSubmenu = true;
      this.pendingRow = null;
      this.clearTimers();
      this.frozenApex = null;
      target.onKeep?.();
      return;
    }
    this.inSubmenu = false;

    // 2. 父行或父面板内 → 更新顶点 A 并维持保护。
    const anchorRect = readRect(target.anchor);
    const parentPanelRect = readRect(target.parentPanel);
    if (
      (anchorRect && isPointInRect(p, anchorRect)) ||
      (parentPanelRect && isPointInRect(p, parentPanelRect))
    ) {
      this.pendingRow = null;
      if (anchorRect && isPointInRect(p, anchorRect)) {
        this.lastInAnchor = p;
        this.frozenApex = p;
      }
      this.clearIntentTimer();
      target.onKeep?.();
      return;
    }

    if (this.frozenApex === null) {
      this.frozenApex = this.computeLeaveApex(p, anchorRect);
    }

    // 3. 更深层子菜单仍在保护中 → 本层保持。
    if (target.isExtraProtected?.(p)) {
      this.clearIntentTimer();
      target.onKeep?.();
      return;
    }

    // 4. 安全三角区 ABC 内 → 只要移动就续期 grace，保持子菜单展开（不误切、不关闭）。
    if (this.isInsideTriangle(p, target)) {
      this.clearIntentTimer();
      if (this.graceMs > 0) this.startGrace();
      target.onKeep?.();
      return;
    }

    // 5. 安全三角区外：离开候选行矩形则清掉候选，统一走短意图延迟裁决。
    if (this.pendingRow && !this.isPointerInPendingRow(p)) {
      this.pendingRow = null;
    }
    this.startIntent();
  }

  private isPointerInPendingRow(p: AimPoint): boolean {
    const pending = this.pendingRow;
    if (!pending || !pending.el) return false;
    return isPointInRect(p, toAimRect(pending.el.getBoundingClientRect()));
  }

  private computeLeaveApex(p: AimPoint, anchorRect: AimRect | null): AimPoint {
    // A 取父行内最后记录的指针位置（吸附到父行边缘会让 A 与子菜单近边只剩几像素间隙，
    // 斜穿下方兄弟行去子菜单的对角轨迹就会落在三角形之外）。
    if (this.lastInAnchor) {
      if (!anchorRect) return { ...this.lastInAnchor };
      return {
        x: Math.min(anchorRect.right, Math.max(anchorRect.left, this.lastInAnchor.x)),
        y: Math.min(anchorRect.bottom, Math.max(anchorRect.top, this.lastInAnchor.y)),
      };
    }
    return { x: p.x, y: p.y };
  }

  private isInsideTriangle(p: AimPoint, target: MenuAimTarget): boolean {
    const subRect = readRect(target.submenu);
    if (!subRect) return false;
    const anchorRect = readRect(target.anchor);
    const side = resolveAimSide(anchorRect, subRect, target.side ?? "right");
    return isInMenuAimZone(p, anchorRect, subRect, side, this.frozenApex);
  }

  private submenuElement(): HTMLElement | null {
    const src = this.target?.submenu;
    if (!src) return null;
    const el = typeof src === "function" ? src() : src;
    return el instanceof HTMLElement ? el : null;
  }

  /** 键盘导航打开子菜单后焦点落在 flyout 内部时，保护其不被鼠标未动的 grace 定时器误关。 */
  private isFocusInSubmenu(): boolean {
    const el = this.submenuElement();
    const active = this.doc?.activeElement ?? null;
    return Boolean(el && active && active !== el.ownerDocument.body && el.contains(active));
  }

  private isPointerInSubmenu(): boolean {
    if (!this.pointer || !this.target) return false;
    return isPointInRect(this.pointer, readRect(this.target.submenu));
  }

  private startGrace(): void {
    this.clearGraceTimer();
    if (this.pointer === null || this.isFocusInSubmenu()) return;
    this.graceTimer = setTimeout(() => {
      this.graceTimer = null;
      this.onGraceEnd();
    }, this.graceMs);
  }

  private onGraceEnd(): void {
    const target = this.target;
    if (!target) return;
    const p = this.pointer;
    if (
      this.isFocusInSubmenu() ||
      this.inSubmenu ||
      this.isPointerInSubmenu() ||
      (p && target.anchor && isPointInRect(p, readRect(target.anchor))) ||
      (p && target.parentPanel && isPointInRect(p, readRect(target.parentPanel))) ||
      (p && target.isExtraProtected?.(p))
    ) {
      this.pendingRow = null;
      target.onKeep?.();
      return;
    }
    // 光标在安全区内停留超时（例如停在斜下方的兄弟行上）：切换到该候选行，否则进入短延迟关闭。
    this.firePendingOrLeave();
  }

  private firePendingOrLeave(): void {
    const target = this.target;
    if (!target) return;
    // 鼠标尚未产生过移动事件，或焦点已在子菜单内（键盘打开）：保持打开，等待真实指针或焦点动作。
    if (this.pointer === null || this.isFocusInSubmenu()) {
      this.pendingRow = null;
      target.onKeep?.();
      return;
    }
    const pending = this.pendingRow;
    const p = this.pointer;
    if (
      pending &&
      p &&
      (!pending.el || isPointInRect(p, toAimRect(pending.el.getBoundingClientRect())))
    ) {
      this.reset();
      pending.run();
      return;
    }
    target.onLeaveSafeZone();
  }

  private startIntent(): void {
    if (this.intentTimer !== null) return;
    this.clearGraceTimer();
    if (this.pointer === null || this.isFocusInSubmenu()) return;
    this.intentTimer = setTimeout(() => {
      this.intentTimer = null;
      const target = this.target;
      if (!target) return;
      const p = this.pointer;
      if (
        this.isFocusInSubmenu() ||
        this.inSubmenu ||
        this.isPointerInSubmenu() ||
        (p && target.anchor && isPointInRect(p, readRect(target.anchor))) ||
      (p && target.parentPanel && isPointInRect(p, readRect(target.parentPanel))) ||
        (p && target.isExtraProtected?.(p))
      ) {
        this.pendingRow = null;
        target.onKeep?.();
        return;
      }
      // 若最后一刻指针又移动回三角区内部，恢复保护而不关闭。
      if (p && this.frozenApex && this.isInsideTriangle(p, target)) {
        target.onKeep?.();
        if (this.graceMs > 0) this.startGrace();
        return;
      }
      this.firePendingOrLeave();
    }, this.intentDelayMs);
  }

  private clearGraceTimer(): void {
    if (this.graceTimer !== null) {
      clearTimeout(this.graceTimer);
      this.graceTimer = null;
    }
  }

  private clearIntentTimer(): void {
    if (this.intentTimer !== null) {
      clearTimeout(this.intentTimer);
      this.intentTimer = null;
    }
  }

  private clearTimers(): void {
    this.clearGraceTimer();
    this.clearIntentTimer();
  }

  private attach(): void {
    if (!this.doc) return;
    this.doc.removeEventListener("mousemove", this.onDocMouseMove, true);
    this.doc.addEventListener("mousemove", this.onDocMouseMove, true);
  }

  private detach(): void {
    this.doc?.removeEventListener("mousemove", this.onDocMouseMove, true);
  }
}

export interface UseMenuAimArgs {
  open: boolean;
  /** 用于区分不同子菜单的 token（如当前打开的项 id）；不传则用 open 本身。 */
  token?: unknown;
  anchorRef: RefObject<HTMLElement | null>;
  flyoutRef: RefObject<HTMLElement | null>;
  side?: AimSide;
  /** 确认离开安全区后的关闭回调。 */
  onClose: () => void;
  /** 处于保护区时的回调（如清理外部 leave timer）。 */
  onKeep?: () => void;
  options?: MenuAimOptions;
}

export interface UseMenuAimApi {
  /** 绑定到子菜单容器 onMouseEnter。 */
  onFlyoutEnter: () => void;
  /** 绑定到子菜单容器 onMouseLeave。 */
  onFlyoutLeave: () => void;
  /** 绑定到父行或宿主面板的 onMouseLeave：在安全三角内保持，离开安全区走短延迟关闭。 */
  onAnchorAreaLeave: () => void;
  /** 保持打开（清理所有待关闭定时器）。 */
  keepOpen: () => void;
  /** 兄弟行 onMouseEnter 先调用：返回 true 表示已被安全三角区拦截，不要立即切换。 */
  interceptRowEnter: (
    run: () => void,
    rowEl?: HTMLElement | null,
    point?: AimPoint | null,
  ) => boolean;
  /** 立即同步指针位置（例如行 onMouseEnter 的 clientX/clientY）。 */
  setPointer: (point: AimPoint) => void;
  /** 立即关闭子菜单 / 键盘导航前调用，清掉全部 aim 状态。 */
  reset: () => void;
  guard: MenuAimGuard;
}

/** 单层子菜单的 React Hook 封装（适用于 UserMenu 主题子菜单、ComposerModelMenu 模型浮层）。 */
export function useMenuAim(args: UseMenuAimArgs): UseMenuAimApi {
  const { open, token, anchorRef, flyoutRef, side = "right", onClose, onKeep, options } =
    args;
  const cbRef = useRef({ onClose, onKeep, side });
  cbRef.current = { onClose, onKeep, side };
  const graceMs = options?.graceMs;
  const intentDelayMs = options?.intentDelayMs;

  const guard = useMemo(
    () =>
      new MenuAimGuard(
        graceMs === undefined && intentDelayMs === undefined
          ? {}
          : { graceMs, intentDelayMs },
      ),
    [graceMs, intentDelayMs],
  );

  // 仅在开关、标识、方向或 DOM ref 变化时重设保护目标；回调经 cbRef 读取最新闭包，DOM rect 经 getter 惰性读取。
  useEffect(() => {
    if (!open) {
      guard.reset();
      return;
    }
    guard.open({
      token: token ?? open,
      anchor: () => anchorRef.current,
      submenu: () => flyoutRef.current,
      side: cbRef.current.side,
      onKeep: () => cbRef.current.onKeep?.(),
      onLeaveSafeZone: () => cbRef.current.onClose(),
    });
    return () => guard.reset();
  }, [open, token, side, anchorRef, flyoutRef, guard]);

  // 卸载时彻底 dispose（含 document mousemove 监听）。
  useEffect(() => () => guard.dispose(), [guard]);

  return useMemo(
    () => ({
      onFlyoutEnter: () => guard.enterSubmenu(),
      onFlyoutLeave: () => guard.leaveSubmenu(),
      onAnchorAreaLeave: () => guard.leaveAnchorArea(),
      keepOpen: () => guard.keepOpen(),
      setPointer: (point: AimPoint) => guard.setPointer(point),
      interceptRowEnter: (
        run: () => void,
        rowEl?: HTMLElement | null,
        point?: AimPoint | null,
      ) => guard.interceptRowEnter(run, rowEl, point),
      reset: () => guard.reset(),
      guard,
    }),
    [guard],
  );
}
