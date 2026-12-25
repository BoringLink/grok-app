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
  /** 固定在离开父行位置的顶点 A；指针回到父行内时恢复跟随。 */
  private frozenApex: AimPoint | null = null;
  private lastInAnchor: AimPoint | null = null;
  private wasInAnchor = false;
  private inSubmenu = false;
  private graceTimer: ReturnType<typeof setTimeout> | null = null;
  private intentTimer: ReturnType<typeof setTimeout> | null = null;
  private phase: "idle" | "grace" | "intent" = "idle";
  private pendingRow: { run: () => void; el: HTMLElement | null } | null = null;

  private readonly onDocMouseMove = (e: MouseEvent) => {
    this.pointer = { x: e.clientX, y: e.clientY };
    this.evaluate();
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
    // 持久跟踪指针位置：使第一次打开菜单前就有真实坐标，子菜单关闭时短暂空窗也不会丢失指针轨迹。
    this.attach();
  }

  /** 由 hover/click 事件直接同步当前指针位置（首次打开时 document 尚未收到过 mousemove）。 */
  setPointer(point: AimPoint): void {
    this.pointer = { x: point.x, y: point.y };
    this.attach();
  }

  /** 开启或同步当前保护目标。token 不变时保留冻结的顶点 A 和进行中的定时器。 */
  open(target: MenuAimTarget): void {    const prev = this.target;
    const sameToken = prev !== null && prev.token === target.token;
    this.target = target;
    this.attach();
    if (!sameToken) {
      this.clearTimers();
      this.frozenApex = null;
      this.lastInAnchor = null;
      this.wasInAnchor = false;
      this.pendingRow = null;
      this.inSubmenu = false;
      const p = this.pointer;
      if (p) {
        const anchorRect = readRect(target.anchor);
        if (anchorRect && isPointInRect(p, anchorRect)) {
          this.wasInAnchor = true;
          this.lastInAnchor = p;
          this.frozenApex = p;
        }
      }
      if (this.isPointerInSubmenu()) {
        target.onKeep?.();
      } else if (this.graceMs > 0) {
        this.startGrace();
      } else {
        this.evaluate();
      }
      return;
    }
    // 同 token 同步：若因异步定位刚进入保护条件，补评估一次（不覆盖进行中的 intent）。
    if (this.phase === "idle" && !this.inSubmenu) {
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

  /**
   * 离开父行或宿主面板区域（如 .cmm__stage）：若指针位于安全三角区内则继续保护，
   * 否则立即进入短意图延迟关闭（替代原先固定 140ms 计时器）。
   */
  leaveAnchorArea(): void {
    if (!this.target) return;
    if (this.inSubmenu || this.isPointerInSubmenu()) {
      this.keepOpen();
      return;
    }
    const p = this.pointer;
    if (p) {
      const anchorRect = readRect(this.target.anchor);
      if (anchorRect && isPointInRect(p, anchorRect)) {
        this.keepOpen();
        return;
      }
      if (!this.frozenApex) {
        this.frozenApex = this.computeLeaveApex(p, anchorRect, this.target);
      }
      if (this.isInsideTriangle(p, this.target)) {
        this.keepOpen();
        if (this.graceMs > 0) this.startGrace();
        return;
      }
    }
    this.clearTimers();
    this.startIntent();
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
    this.frozenApex = this.pointer ? { ...this.pointer } : null;
    this.pendingRow = null;
    if (this.target) {
      this.startIntent();
    }
  }

  /**
   * 行 onMouseEnter 时调用：若指针正位于当前打开子菜单的安全三角区内，则拦截立即切换并记录候选行；
   * 指针随后进入子菜单则取消切换，持续停留在该兄弟行上则在短意图延迟后执行切换。
   * 指针不在安全三角区内（如直接下移点击兄弟项）时立即执行 run。
   * 返回值 true 表示本次已被安全三角区拦截（未立即执行 run）。
   */
  interceptRowEnter(run: () => void, rowEl?: HTMLElement | null, point?: AimPoint | null): boolean {
    if (point) this.pointer = { x: point.x, y: point.y };
    const target = this.target;
    if (!target) {
      this.pendingRow = null;
      run();
      return false;
    }
    const p = this.pointer;
    const subRect = readRect(target.submenu);
    if (!p || (subRect && isPointInRect(p, subRect))) {
      this.pendingRow = null;
      return false;
    }
    const anchorRect = readRect(target.anchor);
    if (anchorRect && isPointInRect(p, anchorRect)) {
      return false;
    }
    if (!this.frozenApex && anchorRect) {
      this.frozenApex = this.computeLeaveApex(p, anchorRect, target);
    }
    if (this.isInsideTriangle(p, target)) {
      this.pendingRow = { run, el: rowEl ?? null };
      target.onKeep?.();
      this.startIntent();
      return true;
    }
    this.pendingRow = null;
    this.clearTimers();
    run();
    return false;
  }

  /** 当前是否仍处于无需关闭的安全保持状态（grace 中或指针在子菜单/父行内）。 */
  isProtecting(): boolean {
    if (!this.target) return false;
    if (this.inSubmenu || this.phase === "grace") return true;
    const p = this.pointer;
    if (p && this.target.anchor && isPointInRect(p, readRect(this.target.anchor))) {
      return true;
    }
    return false;
  }

  /** 关闭保护并清理全部定时器与 document 监听（不影响调用方的开关状态）。 */
  reset(): void {
    this.clearTimers();
    this.target = null;
    this.pendingRow = null;
    this.frozenApex = null;
    this.lastInAnchor = null;
    this.wasInAnchor = false;
    this.inSubmenu = false;
    // 保持 document 监听直到 dispose()，这样下次打开时能拿到最近的真实指针位置。
  }

  dispose(): void {
    this.reset();
    this.pointer = null;
    this.detach();
  }

  private pointerOutsidePendingRow(p: AimPoint): boolean {
    const pending = this.pendingRow;
    if (!pending || !pending.el) return false;
    return !isPointInRect(p, toAimRect(pending.el.getBoundingClientRect()));
  }

  private fireLeave(): void {
    const target = this.target;
    if (!target) return;
    const p = this.pointer;
    const pending = this.pendingRow;
    // 若到期时指针仍停留在被拦截的兄弟行上，切换到该行而不是直接关闭整个子菜单。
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

  private evaluate(): void {
    const target = this.target;
    if (!target) return;
    const p = this.pointer;
    if (!p) return;

    // 1. 指针在子菜单面板内（或 enterSubmenu 已触发但尚无新 mousemove）：解除保护。
    const inSubRect = this.isPointerInSubmenu();
    if (inSubRect || (this.inSubmenu && !p)) {
      this.inSubmenu = true;
      this.pendingRow = null;
      if (this.phase !== "idle") this.clearTimers();
      this.frozenApex = null;
      target.onKeep?.();
      return;
    }
    this.inSubmenu = false;

    // 2. 指针在父行内：跟随父行内最后位置更新 A，并保持保护。
    const anchorRect = readRect(target.anchor);
    if (anchorRect && isPointInRect(p, anchorRect)) {
      this.pendingRow = null;
      this.wasInAnchor = true;
      this.lastInAnchor = p;
      this.frozenApex = p;
      if (this.intentTimer !== null) this.clearIntentTimer();
      if (this.graceTimer === null && this.graceMs > 0) this.startGrace();
      target.onKeep?.();
      return;
    }

    // 3. 刚离开父行（或从父行跳向外部）：冻结顶点 A 在父行近侧边缘，避免三角形随指针移动收缩。
    if (this.frozenApex === null || this.wasInAnchor) {
      this.frozenApex = this.computeLeaveApex(p, anchorRect, target);
      this.wasInAnchor = false;
    }

    // 已在非行区域移动时，清掉不再对应的候选行。
    if (this.pendingRow && this.pointerOutsidePendingRow(p)) {
      this.pendingRow = null;
    }

    // 额外保护区（例如更深层子菜单正被保护）→ 保持当前层展开。
    if (target.isExtraProtected?.(p)) {
      if (this.intentTimer !== null) this.clearIntentTimer();
      target.onKeep?.();
      return;
    }

    const inTriangle = this.isInsideTriangle(p, target);
    if (this.phase === "grace") {
      if (inTriangle) {
        target.onKeep?.();
      } else {
        this.clearGraceTimer();
        this.startIntent();
      }
      return;
    }

    if (this.phase === "intent") {
      // 已有明确待切换候选行时，即使路径短暂擦过三角区也不反复重置延迟，避免兄弟项难以选中。
      if (inTriangle && !this.pendingRow && this.graceMs > 0) {
        this.clearIntentTimer();
        this.startGrace();
        target.onKeep?.();
      }
      return;
    }

    // phase === "idle"（超时后回到 idle）：若重新回到三角走廊则恢复保护，否则按短延迟关闭。
    if (inTriangle && this.graceMs > 0) {
      this.startGrace();
      target.onKeep?.();
    } else {
      this.startIntent();
    }
  }

  private computeLeaveApex(
    p: AimPoint,
    anchorRect: AimRect | null,
    _target: MenuAimTarget,
  ): AimPoint {
    // A 取父行内最后记录的指针位置（不能吸附到父行边缘，否则 A 与子菜单近边只剩几像素间隙，
    // 斜穿下方兄弟行去子菜单的对角轨迹会落在三角形之外）。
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
    // 注意：不能把 p 自身作为默认 apex，否则光标恒等于顶点 A 而误判一切位置都在三角形内。
    return isInMenuAimZone(p, anchorRect, subRect, side, this.frozenApex);
  }

  private isPointerInSubmenu(): boolean {
    if (!this.pointer || !this.target) return false;
    return isPointInRect(this.pointer, readRect(this.target.submenu));
  }

  private startGrace(): void {
    this.clearGraceTimer();
    this.phase = "grace";
    this.graceTimer = setTimeout(() => {
      this.graceTimer = null;
      this.onGraceEnd();
    }, this.graceMs);
  }

  private onGraceEnd(): void {
    this.graceTimer = null;
    const target = this.target;
    if (!target || this.phase !== "grace") return;
    const p = this.pointer;
    if (
      this.inSubmenu ||
      this.isPointerInSubmenu() ||
      (p && target.anchor && isPointInRect(p, readRect(target.anchor))) ||
      (p && target.isExtraProtected?.(p))
    ) {
      this.phase = "idle";
      this.pendingRow = null;
      target.onKeep?.();
      return;
    }
    // 保护窗口到期仍未进入子菜单：交给短意图延迟最终裁决（期间一动仍可回到安全区）。
    this.startIntent();
  }

  private startIntent(): void {
    if (this.intentTimer !== null) return;
    this.clearGraceTimer();
    this.phase = "intent";
    this.intentTimer = setTimeout(() => {
      this.intentTimer = null;
      if (this.phase !== "intent") return;
      this.phase = "idle";
      const target = this.target;
      if (!target) return;
      // 到期前最后一刻若已进入子菜单/父行/额外保护区，不关闭。
      const p = this.pointer;
      if (
        this.inSubmenu ||
        this.isPointerInSubmenu() ||
        (p && target.anchor && isPointInRect(p, readRect(target.anchor))) ||
        (p && target.isExtraProtected?.(p))
      ) {
        this.pendingRow = null;
        target.onKeep?.();
        return;
      }
      this.fireLeave();
    }, this.intentDelayMs);
  }

  private clearGraceTimer(): void {
    if (this.graceTimer !== null) {
      clearTimeout(this.graceTimer);
      this.graceTimer = null;
    }
    if (this.phase === "grace") this.phase = "idle";
  }

  private clearIntentTimer(): void {
    if (this.intentTimer !== null) {
      clearTimeout(this.intentTimer);
      this.intentTimer = null;
    }
    if (this.phase === "intent") this.phase = "idle";
  }

  private clearTimers(): void {
    this.clearGraceTimer();
    this.clearIntentTimer();
    this.phase = "idle";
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
  });

  useEffect(() => () => guard.dispose(), [guard]);

  // 卸载时彻底 dispose。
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
