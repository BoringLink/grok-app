/**
 * Shared side workbench top strip — reuses ResourceViewer `.rp-chrome` styles.
 * [ tabs scroll… ][ + ]········[ dock? ][ expand ][ side ]
 * dock = bottom input toggle, only when expanded.
 * Tab chips support a mature right-click menu (close / close others / …).
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { createT, type Locale } from "@/i18n";
import {
  IconClose,
  IconFileDiff,
  IconFloatComposer,
  IconFolder,
  IconListCheck,
  IconPanelRight,
  IconPlan,
  IconPlus,
  IconRobot,
  IconSideExpand,
  IconSkills,
  IconSplit,
  IconTerminal,
  IconWorld,
} from "@/components/icons";
import { FileKindMark } from "@/components/resource-viewer/FileKindMark";
import { ContextMenu, type ContextMenuItem } from "@/components/ContextMenu";
import { Tip } from "@/components/ui/tooltip";
import { useFloatingMenu } from "@/lib/floatingMenu";
import { disambiguateFileTabLabels } from "@/lib/fileTabChipLabel";
import {
  isSideTabMiddleClick,
  resolveSideTabLabel,
  sideTabCopyPath,
  sideTabNeighborFlags,
  type SideTab,
  type SidePickerKind,
} from "@/lib/sideWorkbench";
import { SidePicker } from "./SidePicker";
import { detectAppPlatform } from "@/lib/appPlatform";
import {
  tauriDragRegion,
  titlebarMaximizeHandlers,
} from "@/components/WindowControls";

export type SideTabBarProps = {
  locale: Locale | string;
  tabs: SideTab[];
  activeId: string | null;
  isGitProject: boolean;
  /** Project cwd — used to resolve absolute paths for「复制路径」. */
  projectPath?: string | null;
  expanded: boolean;
  /** Bottom-docked compressed composer (only when expanded). */
  dockComposer?: boolean;
  /** File paths with unsaved edit buffers (dirty honesty markers). */
  dirtyFilePaths?: readonly string[];
  onActivate: (id: string) => void;
  onCloseTab: (id: string) => void;
  onCloseOtherTabs: (id: string) => void;
  onCloseAllTabs: () => void;
  onCloseTabsToLeft: (id: string) => void;
  onCloseTabsToRight: (id: string) => void;
  onPickNew: (kind: SidePickerKind) => void;
  onToggleExpand: () => void;
  onToggleDockComposer?: () => void;
  /** Bottom-docked terminal beneath the side content. */
  terminalDockOpen?: boolean;
  onToggleTerminalDock?: () => void;
  /** Dynamic split layout: secondary tab shown beside the active one. */
  splitId?: string | null;
  splitCandidates?: readonly SideTab[];
  onSplitTab?: (tabId: string) => void;
  onCloseSplit?: () => void;
  onToggleSide: () => void;
  closeToggleInBar?: boolean;
};

function pathLooksDirty(
  path: string | undefined,
  dirty: readonly string[] | undefined,
): boolean {
  const p = (path || "").trim().replace(/\\/g, "/");
  if (!p || !dirty?.length) return false;
  return dirty.some((d) => {
    const dn = d.replace(/\\/g, "/");
    return dn === p || dn.endsWith("/" + p) || p.endsWith("/" + dn);
  });
}

function tabIcon(tab: SideTab): ReactNode {
  switch (tab.kind) {
    case "file":
      return (
        <FileKindMark
          name={tab.path || tab.name || "file"}
          isDir={false}
        />
      );
    case "browser":
      return <IconWorld size={14} />;
    case "terminal":
      return <IconTerminal size={14} />;
    case "tasks":
      return <IconListCheck size={14} />;
    case "skills":
      return <IconSkills size={14} />;
    case "review":
      return <IconFileDiff size={14} />;
    case "plan":
      return <IconPlan size={14} />;
    case "subagents":
      return <IconRobot size={14} />;
    default:
      return <IconFolder size={14} />;
  }
}

export function SideTabBar({
  locale,
  tabs,
  activeId,
  isGitProject,
  projectPath = null,
  expanded,
  dockComposer = false,
  dirtyFilePaths,
  onActivate,
  onCloseTab,
  onCloseOtherTabs,
  onCloseAllTabs,
  onCloseTabsToLeft,
  onCloseTabsToRight,
  onPickNew,
  onToggleExpand,
  onToggleDockComposer,
  terminalDockOpen = false,
  onToggleTerminalDock,
  splitId = null,
  splitCandidates = [],
  onSplitTab,
  onCloseSplit,
  onToggleSide,
  closeToggleInBar = false,
}: SideTabBarProps) {
  const tr = useMemo(() => createT(locale as Locale), [locale]);
  const titlebarMax = titlebarMaximizeHandlers();
  const dragRegion = tauriDragRegion(detectAppPlatform());
  const [plusOpen, setPlusOpen] = useState(false);
  const [splitOpen, setSplitOpen] = useState(false);
  const plusRef = useRef<HTMLButtonElement>(null);
  const splitRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const splitMenuRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [fadeL, setFadeL] = useState(false);
  const [fadeR, setFadeR] = useState(false);
  const [tabMenu, setTabMenu] = useState<{
    x: number;
    y: number;
    tab: SideTab;
  } | null>(null);

  const fileLabelById = useMemo(() => {
    const files = tabs.filter((t) => t.kind === "file");
    return disambiguateFileTabLabels(
      files.map((t) => ({
        id: t.id,
        path: t.path,
        name: resolveSideTabLabel(t, (k) => tr(k as never)),
      })),
    );
  }, [tabs, tr]);

  const { pos, style } = useFloatingMenu({
    open: plusOpen,
    triggerRef: plusRef,
    panelRef,
    onClose: () => setPlusOpen(false),
    placement: "down",
    // Shrink-wrap to widest row (icon + label + shortcut + padding).
    fitContent: true,
    estHeight: 220,
    gap: 6,
  });

  const {
    pos: splitPos,
    style: splitStyle,
  } = useFloatingMenu({
    open: splitOpen,
    triggerRef: splitRef,
    panelRef: splitMenuRef,
    onClose: () => setSplitOpen(false),
    placement: "down",
    align: "end",
    fitContent: true,
    estHeight: Math.min(320, 44 + Math.max(splitCandidates.length, 1) * 36),
    gap: 6,
  });

  useEffect(() => {
    if (!splitOpen) return;
    if (!splitId && splitCandidates.length === 0) setSplitOpen(false);
  }, [splitCandidates.length, splitId, splitOpen]);

  const updateFades = useCallback(() => {
    const el = scrollRef.current;
    if (!el) {
      setFadeL(false);
      setFadeR(false);
      return;
    }
    const { scrollLeft, scrollWidth, clientWidth } = el;
    setFadeL(scrollLeft > 2);
    setFadeR(scrollLeft + clientWidth < scrollWidth - 2);
  }, []);

  useEffect(() => {
    updateFades();
    const el = scrollRef.current;
    if (!el) return;
    el.addEventListener("scroll", updateFades, { passive: true });
    const ro = new ResizeObserver(updateFades);
    ro.observe(el);
    return () => {
      el.removeEventListener("scroll", updateFades);
      ro.disconnect();
    };
  }, [tabs, updateFades]);

  const openTabMenu = useCallback(
    (e: ReactMouseEvent, tab: SideTab) => {
      e.preventDefault();
      e.stopPropagation();
      setPlusOpen(false);
      // Focus the target tab so close actions match user intent.
      onActivate(tab.id);
      setTabMenu({ x: e.clientX, y: e.clientY, tab });
    },
    [onActivate],
  );

  const copyTabPath = useCallback(
    async (tab: SideTab) => {
      // Always absolute filesystem path (never basename / relative alone).
      const text = sideTabCopyPath(tab, projectPath);
      if (!text) return;
      try {
        await navigator.clipboard.writeText(text);
      } catch {
        try {
          const ta = document.createElement("textarea");
          ta.value = text;
          ta.style.position = "fixed";
          ta.style.left = "-9999px";
          document.body.appendChild(ta);
          ta.select();
          document.execCommand("copy");
          document.body.removeChild(ta);
        } catch {
          /* ignore */
        }
      }
    },
    [projectPath],
  );

  const tabMenuItems: ContextMenuItem[] = useMemo(() => {
    if (!tabMenu) return [];
    const tab = tabMenu.tab;
    // Prefer live tabs list (may have changed while menu open).
    const live = tabs.find((t) => t.id === tab.id) ?? tab;
    const flags = sideTabNeighborFlags(tabs, live.id);
    // File preview only — absolute path when resolvable.
    const absPath = sideTabCopyPath(live, projectPath);

    const items: ContextMenuItem[] = [
      {
        id: "close",
        label: tr("side.tab.ctxClose"),
        onClick: () => onCloseTab(live.id),
      },
      {
        id: "close-others",
        label: tr("side.tab.ctxCloseOthers"),
        disabled: !flags.hasOthers,
        onClick: () => onCloseOtherTabs(live.id),
      },
      {
        id: "close-right",
        label: tr("side.tab.ctxCloseRight"),
        disabled: !flags.hasRight,
        onClick: () => onCloseTabsToRight(live.id),
      },
      {
        id: "close-left",
        label: tr("side.tab.ctxCloseLeft"),
        disabled: !flags.hasLeft,
        onClick: () => onCloseTabsToLeft(live.id),
      },
      {
        id: "close-all",
        label: tr("side.tab.ctxCloseAll"),
        danger: true,
        disabled: tabs.length === 0,
        onClick: () => onCloseAllTabs(),
      },
    ];
    if (absPath) {
      items.push(
        { id: "sep-copy", separator: true },
        {
          id: "copy-path",
          label: tr("side.tab.copyPath"),
          onClick: () => {
            void copyTabPath(live);
          },
        },
      );
    }
    return items;
  }, [
    tabMenu,
    tabs,
    projectPath,
    tr,
    onCloseTab,
    onCloseOtherTabs,
    onCloseTabsToLeft,
    onCloseTabsToRight,
    onCloseAllTabs,
    copyTabPath,
  ]);

  return (
    <div
      className="rp-chrome sw-chrome"
      data-testid="side-tab-bar"
      {...titlebarMax}
    >
      {/* Cluster: tabs + + stick together on the left; expand/side stay flush right */}
      <div
        className={
          "sw-tabs-cluster" +
          (fadeL ? " sw-tabs--fade-l" : "") +
          (fadeR ? " sw-tabs--fade-r" : "")
        }
      >
        <div
          ref={scrollRef}
          className="rp-tabs__scroll sw-tabs__scroll"
          role="tablist"
          aria-label={tr("side.tabsAria")}
        >
          {tabs.length === 0 ? (
            <div className="rp-tabs__placeholder">
              <span className="rp-tabs__hint">{tr("side.emptyTabsHint")}</span>
            </div>
          ) : (
            tabs.map((tab) => {
              const active = tab.id === activeId;
              const isSplit = !!splitId && tab.id === splitId;
              const kindLabel = resolveSideTabLabel(tab, (k) =>
                tr(k as never),
              );
              const label =
                tab.kind === "file"
                  ? (fileLabelById.get(tab.id) ?? kindLabel)
                  : kindLabel;
              const hoverLabel =
                tab.kind === "file" && tab.path
                  ? tab.path.replace(/\\/g, "/")
                  : kindLabel;
              const showName = tab.kind === "file" || active || isSplit;
              const dirty =
                tab.kind === "file" &&
                pathLooksDirty(tab.path, dirtyFilePaths);
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  title={
                    dirty
                      ? `${hoverLabel} · ${tr("resources.unsaved")}`
                      : hoverLabel
                  }
                  className={
                    "rp-tab" +
                    (active ? " is-active" : " is-inactive") +
                    (tab.kind === "file" ? " rp-tab--named" : "") +
                    (isSplit ? " is-split" : "") +
                    (dirty ? " is-dirty" : "")
                  }
                  data-testid={`side-tab-${tab.kind}`}
                  data-dirty={dirty ? "true" : undefined}
                  data-split={isSplit ? "true" : undefined}
                  onClick={() => onActivate(tab.id)}
                  onAuxClick={(e) => {
                    // Browser-style middle-click closes the *clicked* tab
                    // (not only the active one). Same path as the × button.
                    if (!isSideTabMiddleClick(e)) return;
                    e.preventDefault();
                    e.stopPropagation();
                    onCloseTab(tab.id);
                  }}
                  onMouseDown={(e) => {
                    // Prevent middle-click auto-scroll / paste chrome.
                    if (isSideTabMiddleClick(e)) e.preventDefault();
                  }}
                  onContextMenu={(e) => openTabMenu(e, tab)}
                >
                  {tabIcon(tab)}
                  {showName ? (
                    <span className="rp-tab__name">{label}</span>
                  ) : null}
                  {isSplit ? (
                    <span
                      className="rp-tab__split"
                      title={tr("side.split.shownBeside")}
                      aria-hidden
                    >
                      <IconSplit size={12} />
                    </span>
                  ) : null}
                  {dirty ? (
                    <span className="rp-tab__dirty" aria-hidden>
                      ●
                    </span>
                  ) : null}
                  {active ? (
                    <span
                      className="rp-tab__x"
                      role="button"
                      tabIndex={0}
                      title={tr("side.tabClose")}
                      onClick={(e) => {
                        e.stopPropagation();
                        onCloseTab(tab.id);
                      }}
                      onAuxClick={(e) => {
                        if (!isSideTabMiddleClick(e)) return;
                        e.preventDefault();
                        e.stopPropagation();
                        onCloseTab(tab.id);
                      }}
                      onContextMenu={(e) => {
                        // Let the tab chip own the menu (not only the ×).
                        e.preventDefault();
                        e.stopPropagation();
                        openTabMenu(e, tab);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.stopPropagation();
                          onCloseTab(tab.id);
                        }
                      }}
                    >
                      <IconClose size={12} />
                    </span>
                  ) : null}
                </button>
              );
            })
          )}
        </div>
        <Tip label={tr("side.plus")}>
          <button
            ref={plusRef}
            type="button"
            className={"chrome-btn sw-plus" + (plusOpen ? " is-on" : "")}
            aria-label={tr("side.plus")}
            aria-expanded={plusOpen}
            data-testid="side-plus"
            onClick={() => {
              setSplitOpen(false);
              setPlusOpen((v) => !v);
            }}
          >
            <IconPlus size={16} />
          </button>
        </Tip>
      </div>

      {/* Empty strip between tabs/+ and right actions — window drag (titlebar). */}
      <div
        className="sw-chrome__drag"
        data-tauri-drag-region={dragRegion}
        aria-hidden
        {...titlebarMax}
      />

      <div className="rp-chrome__actions">
        {onSplitTab && (splitId || splitCandidates.length > 0) ? (
          <Tip label={tr("side.split.button")}>
            <button
              ref={splitRef}
              type="button"
              className={
                "chrome-btn main__pane-toggle" + (splitId ? " is-on" : "")
              }
              aria-label={tr("side.split.button")}
              aria-haspopup="menu"
              aria-expanded={splitOpen}
              aria-pressed={!!splitId}
              data-testid="side-split-button"
              onClick={() => {
                setPlusOpen(false);
                setSplitOpen((v) => !v);
              }}
            >
              <IconSplit size={16} />
            </button>
          </Tip>
        ) : null}
        {onToggleTerminalDock ? (
          <Tip label={tr("side.terminalDock.toggle")}>
            <button
              type="button"
              className={
                "chrome-btn main__pane-toggle" +
                (terminalDockOpen ? " is-on" : "")
              }
              aria-label={tr("side.terminalDock.toggle")}
              aria-pressed={terminalDockOpen}
              data-testid="side-terminal-dock-toggle"
              onClick={() => onToggleTerminalDock()}
            >
              <IconTerminal size={16} />
            </button>
          </Tip>
        ) : null}
        {/* Dock input: only when side is expanded (icon toggle, default off). */}
        {expanded ? (
          <Tip
            label={
              dockComposer
                ? tr("side.dockComposerOn")
                : tr("side.dockComposer")
            }
          >
            <button
              type="button"
              className={
                "chrome-btn main__pane-toggle" +
                (dockComposer ? " is-on" : "")
              }
              aria-label={
                dockComposer
                  ? tr("side.dockComposerOn")
                  : tr("side.dockComposer")
              }
              aria-pressed={dockComposer}
              data-testid="side-dock-composer"
              onClick={() => onToggleDockComposer?.()}
            >
              <IconFloatComposer size={16} />
            </button>
          </Tip>
        ) : null}
        <Tip label={tr("side.expand")}>
          <button
            type="button"
            className={
              "chrome-btn main__pane-toggle" + (expanded ? " is-on" : "")
            }
            aria-label={tr("side.expand")}
            aria-pressed={expanded}
            data-testid="side-expand"
            onClick={onToggleExpand}
          >
            <IconSideExpand size={16} />
          </button>
        </Tip>
        {expanded || closeToggleInBar ? (
          <Tip label={tr("side.toggle")}>
            <button
              type="button"
              className="chrome-btn main__pane-toggle is-on"
              aria-label={tr("side.toggle")}
              aria-pressed
              data-testid="side-toggle-in-bar"
              onClick={onToggleSide}
            >
              <IconPanelRight size={16} />
            </button>
          </Tip>
        ) : null}
      </div>

      {plusOpen && pos
        ? createPortal(
            <div
              ref={panelRef}
              className="menu-panel sw-plus-menu"
              style={style}
              data-testid="side-plus-menu"
              onMouseDown={(e) => e.stopPropagation()}
            >
              <SidePicker
                locale={locale}
                isGitProject={isGitProject}
                compact
                onPick={(kind) => {
                  setPlusOpen(false);
                  onPickNew(kind);
                }}
              />
            </div>,
            document.body,
          )
        : null}

      {splitOpen && splitPos
        ? createPortal(
            <div
              ref={splitMenuRef}
              className="menu-panel sw-plus-menu sw-split-menu"
              role="menu"
              style={splitStyle}
              data-testid="side-split-menu"
              onMouseDown={(e) => e.stopPropagation()}
            >
              <div className="sw-split-menu__title">
                {tr("side.split.menuTitle")}
              </div>
              {splitCandidates.map((tab) => {
                const rawLabel = resolveSideTabLabel(tab, (k) =>
                  tr(k as never),
                );
                const label =
                  tab.kind === "file"
                    ? (fileLabelById.get(tab.id) ?? rawLabel)
                    : rawLabel;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="menuitem"
                    className="sw-picker__item sw-split-menu__item"
                    data-testid={`side-split-pick-${tab.kind}`}
                    onClick={() => {
                      setSplitOpen(false);
                      onSplitTab?.(tab.id);
                    }}
                  >
                    <span className="sw-picker__ico" aria-hidden>
                      {tabIcon(tab)}
                    </span>
                    <span className="sw-split-menu__label">{label}</span>
                  </button>
                );
              })}
              {splitId && onCloseSplit ? (
                <>
                  {splitCandidates.length > 0 ? (
                    <div className="sw-split-menu__sep" aria-hidden />
                  ) : null}
                  <button
                    type="button"
                    role="menuitem"
                    className="sw-picker__item sw-split-menu__item sw-split-menu__item--close"
                    data-testid="side-split-close"
                    onClick={() => {
                      setSplitOpen(false);
                      onCloseSplit();
                    }}
                  >
                    <span className="sw-picker__ico" aria-hidden>
                      <IconClose size={14} />
                    </span>
                    <span className="sw-split-menu__label">
                      {tr("side.split.close")}
                    </span>
                  </button>
                </>
              ) : null}
            </div>,
            document.body,
          )
        : null}

      <ContextMenu
        open={!!tabMenu}
        x={tabMenu?.x ?? 0}
        y={tabMenu?.y ?? 0}
        items={tabMenuItems}
        onClose={() => setTabMenu(null)}
        estimatedWidth={200}
        estimatedHeight={260}
        className="sw-tab-ctx-menu"
      />
    </div>
  );
}
