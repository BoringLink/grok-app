/**
 * Bottom-docked terminal panel under the Side Workbench content (Cursor-style).
 * Each chat scope keeps its PTY tabs mounted while the dock is hidden or
 * another chat is active; closing a tab unmounts and kills its PTY.
 */

import {
  lazy,
  Suspense,
  useCallback,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { createT, type Locale } from "@/i18n";
import {
  IconChevronDown,
  IconClose,
  IconPlus,
  IconRefresh,
  IconTerminal,
} from "@/components/icons";
import { PATH_TIP_MAX_W, Tip } from "@/components/ui/tooltip";
import {
  TERMINAL_DOCK_HEIGHT_MIN,
  TERMINAL_DOCK_MAX_RATIO,
  clampTerminalDockHeight,
  type TerminalDockTab,
  type TerminalDockState,
} from "@/lib/terminalDock";

const TerminalTab = lazy(async () => {
  const m = await import("./TerminalTab");
  return { default: m.TerminalTab };
});

export type TerminalDockProps = {
  locale: Locale | string;
  state: TerminalDockState;
  /** No other panel is open: the terminal fills the side workbench. */
  fill?: boolean;
  activeScope: string;
  paneActive: boolean;
  onClose: () => void;
  onNewTab: (scope: string) => void;
  onSelectTab: (scope: string, tabId: string) => void;
  onCloseTab: (scope: string, tabId: string) => void;
  onRestart: (scope: string) => void;
  onHeightChange: (height: number, maxPx?: number) => void;
};

export function TerminalDock({
  locale,
  state,
  fill = false,
  activeScope,
  paneActive,
  onClose,
  onNewTab,
  onSelectTab,
  onCloseTab,
  onRestart,
  onHeightChange,
}: TerminalDockProps) {
  const tr = useMemo(() => createT(locale as Locale), [locale]);
  const rootRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{
    startY: number;
    startH: number;
    max: number;
    last: number;
  } | null>(null);
  const tabRefs = useRef(new Map<string, HTMLButtonElement>());
  const [resizing, setResizing] = useState(false);
  const [dragHeight, setDragHeight] = useState<number | null>(null);

  const hosts = useMemo(
    () =>
      Object.entries(state.scopes).flatMap(([scope, dockScope]) =>
        dockScope.tabs.map((host) => ({ scope, host })),
      ),
    [state.scopes],
  );
  const currentScope = state.scopes[activeScope];
  const tabs: TerminalDockTab[] = currentScope?.tabs ?? [];
  const activeTabId = currentScope?.activeTabId ?? null;
  const activeTab = tabs.find((tab) => tab.tabId === activeTabId);
  const hasHosts = hosts.length > 0;

  const onTabKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLButtonElement>, index: number) => {
      let nextIndex: number;
      if (e.key === "ArrowRight") {
        nextIndex = (index + 1) % tabs.length;
      } else if (e.key === "ArrowLeft") {
        nextIndex = (index - 1 + tabs.length) % tabs.length;
      } else if (e.key === "Home") {
        nextIndex = 0;
      } else if (e.key === "End") {
        nextIndex = tabs.length - 1;
      } else {
        return;
      }
      const nextTab = tabs[nextIndex];
      if (!nextTab) return;
      e.preventDefault();
      onSelectTab(activeScope, nextTab.tabId);
      tabRefs.current.get(nextTab.tabId)?.focus();
    },
    [activeScope, onSelectTab, tabs],
  );

  const onResizePointerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      e.preventDefault();
      const sw = rootRef.current?.closest(".sw") as HTMLElement | null;
      const max = Math.floor(
        (sw?.clientHeight ?? window.innerHeight) * TERMINAL_DOCK_MAX_RATIO,
      );
      dragRef.current = {
        startY: e.clientY,
        startH: state.height,
        max,
        last: state.height,
      };
      setDragHeight(state.height);
      setResizing(true);
      e.currentTarget.setPointerCapture(e.pointerId);
    },
    [state.height],
  );

  const onResizePointerMove = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current;
      if (!drag) return;
      const dy = drag.startY - e.clientY;
      const next = clampTerminalDockHeight(drag.startH + dy, drag.max);
      drag.last = next;
      setDragHeight(next);
    },
    [],
  );

  const onResizePointerUp = useCallback(() => {
    const drag = dragRef.current;
    dragRef.current = null;
    setResizing(false);
    setDragHeight(null);
    if (drag) onHeightChange(drag.last, drag.max);
  }, [onHeightChange]);

  const onResizeKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLDivElement>) => {
      if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
      e.preventDefault();
      const delta = e.key === "ArrowUp" ? 16 : -16;
      const sw = rootRef.current?.closest(".sw") as HTMLElement | null;
      const max = Math.floor(
        (sw?.clientHeight ?? window.innerHeight) * TERMINAL_DOCK_MAX_RATIO,
      );
      onHeightChange(
        clampTerminalDockHeight(state.height + delta, max),
        max,
      );
    },
    [onHeightChange, state.height],
  );

  if (!hasHosts) return null;

  const paintHeight = dragHeight ?? state.height;

  return (
    <div
      ref={rootRef}
      className={
        "sw-dock-term" +
        (resizing ? " is-resizing" : "") +
        (fill ? " sw-dock-term--fill" : "")
      }
      data-open={state.open ? "true" : "false"}
      data-fill={fill ? "true" : undefined}
      data-testid="terminal-dock"
      aria-hidden={!state.open}
      inert={!state.open ? true : undefined}
      style={
        state.open
          ? fill
            ? undefined
            : { height: paintHeight }
          : { height: 0 }
      }
    >
      <div
        className="sw-dock-term__resize"
        role="separator"
        tabIndex={state.open ? 0 : -1}
        aria-orientation="horizontal"
        aria-label={tr("side.terminalDock.resize")}
        aria-valuemin={TERMINAL_DOCK_HEIGHT_MIN}
        aria-valuenow={Math.round(paintHeight)}
        data-testid="terminal-dock-resize"
        onPointerDown={onResizePointerDown}
        onPointerMove={onResizePointerMove}
        onPointerUp={onResizePointerUp}
        onPointerCancel={onResizePointerUp}
        onKeyDown={onResizeKeyDown}
      />
      <div className="sw-dock-term__bar">
        <div className="sw-dock-term__tab-strip">
          <div
            className="sw-dock-term__tabs"
            role="tablist"
            aria-label={tr("side.terminal.title")}
            data-testid="terminal-dock-tablist"
          >
            {tabs.map((tab, index) => {
              const label = tr("side.terminalDock.tab", { n: index + 1 });
              const closeLabel = tr("side.terminalDock.closeTab", {
                tab: label,
              });
              const selected = tab.tabId === activeTabId;
              return (
                <div
                  key={tab.tabId}
                  className={
                    "sw-dock-term__tab-item" +
                    (selected ? " is-active" : "")
                  }
                >
                  <Tip label={tab.projectPath ?? ""} maxWidth={PATH_TIP_MAX_W}>
                    <button
                      ref={(node) => {
                        if (node) tabRefs.current.set(tab.tabId, node);
                        else tabRefs.current.delete(tab.tabId);
                      }}
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      tabIndex={selected ? 0 : -1}
                      title={tab.projectPath ?? undefined}
                      className={
                        "rp-tab rp-tab--named sw-dock-term__tab " +
                        (selected ? "is-active" : "is-inactive")
                      }
                      data-testid={`terminal-dock-tab-${tab.tabId}`}
                      data-terminal-dock-tab-id={tab.tabId}
                      onClick={() => onSelectTab(activeScope, tab.tabId)}
                      onKeyDown={(e) => onTabKeyDown(e, index)}
                    >
                      <IconTerminal size={14} aria-hidden />
                      <span className="rp-tab__name">{label}</span>
                    </button>
                  </Tip>
                  <Tip label={closeLabel}>
                    <button
                      type="button"
                      className="rp-tab__x sw-dock-term__tab-close"
                      aria-label={closeLabel}
                      data-testid={`terminal-dock-close-${tab.tabId}`}
                      onClick={() => onCloseTab(activeScope, tab.tabId)}
                    >
                      <IconClose size={12} aria-hidden />
                    </button>
                  </Tip>
                </div>
              );
            })}
          </div>
          <Tip label={tr("side.terminalDock.newTab")}>
            <button
              type="button"
              className="sw-dock-term__btn sw-dock-term__new"
              aria-label={tr("side.terminalDock.newTab")}
              data-testid="terminal-dock-new-tab"
              onClick={() => onNewTab(activeScope)}
            >
              <IconPlus size={14} aria-hidden />
            </button>
          </Tip>
        </div>
        <span className="sw-dock-term__actions">
          <Tip label={tr("side.terminal.restart")}>
            <button
              type="button"
              className="sw-dock-term__btn"
              aria-label={tr("side.terminal.restart")}
              data-testid="terminal-dock-restart"
              disabled={!activeTab}
              onClick={() => {
                if (activeTab) onRestart(activeScope);
              }}
            >
              <IconRefresh size={14} aria-hidden />
            </button>
          </Tip>
          <Tip label={tr("side.terminalDock.hide")}>
            <button
              type="button"
              className="sw-dock-term__btn"
              aria-label={tr("side.terminalDock.hide")}
              data-testid="terminal-dock-hide"
              onClick={onClose}
            >
              <IconChevronDown size={14} aria-hidden />
            </button>
          </Tip>
        </span>
      </div>
      <div className="sw-dock-term__body" hidden={!state.open}>
        {hosts.map(({ scope, host }) => {
          const isActive =
            state.open &&
            scope === activeScope &&
            host.tabId === activeTabId;
          return (
            <div
              key={`${scope}:${host.tabId}`}
              className="sw-dock-term__host"
              hidden={!isActive}
              aria-hidden={!isActive}
              data-terminal-dock-scope={scope}
              data-terminal-dock-tab-id={host.tabId}
            >
              <Suspense fallback={null}>
                <TerminalTab
                  locale={locale}
                  tabId={host.tabId}
                  ownerKey={scope}
                  projectPath={host.projectPath}
                  sshAlias={host.sshAlias}
                  active={paneActive && isActive}
                />
              </Suspense>
            </div>
          );
        })}
      </div>
    </div>
  );
}
