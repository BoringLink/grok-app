/**
 * Codex-style right Side Workbench shell.
 * Visual shell reuses ResourceViewer `.rp` / `.rp-chrome` styles — function
 * layer only; does not invent a second design system.
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { createT, type Locale, type MessageKey } from "@/i18n";
import { GlassModal } from "@/components/GlassModal";
import type { PlanReviewState } from "@/lib/planBody";
import { hasReviewablePlan, shouldOpenPlanSideTab } from "@/lib/planModePro";
import type { SessionFileChange } from "@/lib/sessionChanges";
import {
  activeSideTab,
  applySideStripClose,
  closeSideTab,
  emptySideWorkbenchState,
  isCloseSideTabChord,
  isSideTabVisibleInScope,
  openSideTab,
  openSideTabFromPicker,
  planBulkClose,
  resolveSideSplitTab,
  setSideSplitTab,
  sideSplitCandidates,
  terminalScopeKey,
  visibleSideTabs,
  type BulkCloseAction,
  setActiveSideTab,
  setTreeVisible,
  toggleSideExpanded,
  type SidePickerKind,
  type SideTab,
  type SideWorkbenchState,
} from "@/lib/sideWorkbench";
import {
  clampSideSplitRatio,
  loadSideSplitRatio,
  saveSideSplitRatio,
  type SideSplitStorage,
} from "@/lib/sideWorkbenchSplit";
import { isShortcutRecordingActive } from "@/lib/shortcutRemap";
import * as api from "@/lib/api";
import type { ResourceOpenTarget } from "@/components/resource-viewer/types";
import type { SkillInfo } from "@/lib/slashCatalog";
import type { SkillsPickerSkill } from "@/lib/skillsTaskPicker";
import { FilesWorkspace } from "./FilesWorkspace";
import { PlanTab, type PlanTabChrome } from "./PlanTab";
import { ReviewTab } from "./ReviewTab";
import { SkillsTab } from "./SkillsTab";
import { TasksTab } from "./TasksTab";
import { SidePicker } from "./SidePicker";
import { SideTabBar } from "./SideTabBar";
import { SideTabBody } from "./SideTabBody";
import { SideSplitResizer } from "./SideSplitResizer";
import { TerminalDock } from "./TerminalDock";
import { useTerminalDock } from "@/hooks/useTerminalDock";
import {
  isTerminalDockElementFocused,
  resolveFocusedTerminalDockClose,
} from "@/lib/terminalDock";
import {
  closeTerminalDockTabFor,
  closeTerminalDockPanel,
  newTerminalDockTabFor,
  openTerminalDockFor,
  selectTerminalDockTabFor,
  setTerminalDockHeightPx,
  syncTerminalDockScopeFor,
} from "@/lib/terminalDockStore";
import { subscribeSubagentViewerRequests } from "@/lib/subagentViewerRequest";
import { subagentLiveStore } from "@/lib/subagentLiveStore";
import { useSubagents } from "@/hooks/useSubagents";

export type SideWorkbenchProps = {
  locale: Locale | string;
  sessionId?: string | null;
  projectPath?: string | null;
  /** Project root for the Tasks tab; `projectPath` may be a chat worktree. */
  taskProjectPath?: string | null;
  sshAlias?: string | null;
  projectName?: string | null;
  isGitProject?: boolean;
  state?: SideWorkbenchState;
  onStateChange?: (next: SideWorkbenchState) => void;
  onCloseSide: () => void;
  closeToggleInBar?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
  /** Bottom-docked compressed composer over expanded side content. */
  dockComposer?: boolean;
  onToggleDockComposer?: () => void;
  paneActive?: boolean;
  sessionChanges?: SessionFileChange[];
  /** Host-lifted focus from turn changed-files chips (#998). */
  reviewFocusPath?: string | null;
  reviewFocusToken?: number;
  reviewPinnedPaths?: readonly string[];
  plan?: PlanReviewState | null;
  planFocusKey?: number | null;
  /** PLAN-MODE-PRO empty-state context for Plan tab. */
  planChrome?: PlanTabChrome | null;
  onApprovePlan?: () => void;
  onRequestPlanChanges?: (note?: string) => void;
  onDismissPlan?: () => void;
  onOpenPlanHistory?: () => void;
  openRequest?: ResourceOpenTarget | null;
  onOpenRequestConsumed?: () => void;
  /** Host ⌘W: close the active tab via the same dirty-confirm path as ×. */
  closeActiveRequest?: { token: number } | null;
  onCloseActiveRequestConsumed?: () => void;
  autoOpenPlanTab?: boolean;
  /** Host skills catalog for Find skills side tab. */
  skillInfos?: readonly SkillInfo[];
  skillsLoading?: boolean;
  skillsLoadError?: string | null;
  onSelectSkill?: (skill: SkillsPickerSkill) => void;
};

function splitStorage(): SideSplitStorage | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

export function updateBrowserTabMetadata(
  state: SideWorkbenchState,
  tabId: string,
  url: string,
  title?: string,
): SideWorkbenchState {
  let changed = false;
  const tabs = state.tabs.map((tab) => {
    if (tab.id !== tabId || tab.kind !== "browser") return tab;
    changed = true;
    return {
      ...tab,
      url,
      title: title || tab.title,
      name: title || tab.name,
    };
  });
  return changed ? { ...state, tabs } : state;
}

export function SideWorkbench({
  locale,
  sessionId = null,
  projectPath = null,
  taskProjectPath = null,
  sshAlias = null,
  projectName = null,
  isGitProject = false,
  state: controlled,
  onStateChange,
  onCloseSide,
  closeToggleInBar = false,
  onExpandedChange,
  dockComposer = false,
  onToggleDockComposer,
  paneActive = true,
  sessionChanges = [],
  reviewFocusPath: reviewFocusPathProp = null,
  reviewFocusToken: reviewFocusTokenProp = 0,
  reviewPinnedPaths = [],
  plan = null,
  planFocusKey = null,
  planChrome = null,
  onApprovePlan,
  onRequestPlanChanges,
  onDismissPlan,
  onOpenPlanHistory,
  openRequest = null,
  onOpenRequestConsumed,
  closeActiveRequest = null,
  onCloseActiveRequestConsumed,
  autoOpenPlanTab = true,
  skillInfos = [],
  skillsLoading = false,
  skillsLoadError = null,
  onSelectSkill,
}: SideWorkbenchProps) {
  const [internal, setInternal] = useState(emptySideWorkbenchState);
  const state = controlled ?? internal;
  /**
   * Terminal tabs of other chat sessions stay in `state.tabs` (their PTYs must
   * survive) but are hidden from this session's strip and close actions.
   */
  const terminalScope = useMemo(
    () => terminalScopeKey({ sessionId, projectPath }),
    [sessionId, projectPath],
  );
  const visibleTabs = useMemo(
    () => visibleSideTabs(state.tabs, terminalScope),
    [state.tabs, terminalScope],
  );
  const terminalDock = useTerminalDock();
  const dockMeta = useMemo(
    () => ({ projectPath, sshAlias }),
    [projectPath, sshAlias],
  );
  const [splitRatio, setSplitRatio] = useState(() =>
    loadSideSplitRatio(splitStorage()),
  );

  // Keep scope metadata current while hidden; an open dock entering a new chat
  // gets that scope's first tab while the other scopes remain mounted.
  useEffect(() => {
    if (!terminalDock.scopes[terminalScope]) {
      if (terminalDock.open) openTerminalDockFor(terminalScope, dockMeta);
      return;
    }
    syncTerminalDockScopeFor(terminalScope, dockMeta);
  }, [terminalDock.open, terminalDock.scopes, terminalScope, dockMeta]);

  const lastPlanFocusKey = useRef<number | null>(null);
  const [dirtyPaths, setDirtyPaths] = useState<string[]>([]);
  const [closePathRequest, setClosePathRequest] = useState<{
    path: string;
    token: number;
    sideTabId: string;
  } | null>(null);
  const closeTokenRef = useRef(0);
  /** Turn changed-files chip → Review scroll target (#998). */
  const [reviewFocusPath, setReviewFocusPath] = useState<string | null>(null);
  const [reviewFocusToken, setReviewFocusToken] = useState(0);
  const [bulkCloseConfirm, setBulkCloseConfirm] = useState<{
    next: SideWorkbenchState;
    dirtyCount: number;
    totalCount: number;
    openSidePane?: boolean;
  } | null>(null);
  const tr = useMemo(
    () => createT((locale as Locale) || "en"),
    [locale],
  );
  const runs = useSubagents(sessionId);

  const setState = useCallback(
    (next: SideWorkbenchState) => {
      if (onStateChange) onStateChange(next);
      else setInternal(next);
    },
    [onStateChange],
  );

  const updateBrowserTab = useCallback(
    (tabId: string, url: string, title?: string) => {
      setState(updateBrowserTabMetadata(state, tabId, url, title));
    },
    [setState, state],
  );

  /**
   * After close mutations: if the strip is empty, collapse the right aside
   * (same as the chrome “hide side” control) so users are not left on the
   * empty picker full-height panel.
   */
  const applyCloseState = useCallback(
    (next: SideWorkbenchState) => {
      setState(next);
      if (visibleSideTabs(next.tabs, terminalScope).length === 0) {
        onCloseSide();
      }
    },
    [setState, onCloseSide, terminalScope],
  );

  const isFilePathDirty = useCallback(
    (path: string | undefined) => {
      const p = (path || "").trim();
      if (!p) return false;
      const norm = p.replace(/\\/g, "/");
      return dirtyPaths.some((d) => {
        const dn = d.replace(/\\/g, "/");
        return dn === norm || dn.endsWith("/" + norm) || norm.endsWith("/" + dn);
      });
    },
    [dirtyPaths],
  );

  /** Close a side tab; file tabs with dirty buffers go through FilesWorkspace. */
  const requestCloseSideTab = useCallback(
    (id: string) => {
      const tab = state.tabs.find((t) => t.id === id);
      if (tab?.kind === "file" && tab.path && isFilePathDirty(tab.path)) {
        closeTokenRef.current += 1;
        setClosePathRequest({
          path: tab.path,
          token: closeTokenRef.current,
          sideTabId: id,
        });
        return;
      }
      applyCloseState(closeSideTab(state, id));
    },
    [applyCloseState, isFilePathDirty, state],
  );

  const dirtyTabIds = useMemo(
    () =>
      state.tabs
        .filter((t) => t.kind === "file" && isFilePathDirty(t.path))
        .map((t) => t.id),
    [state.tabs, isFilePathDirty],
  );

  useEffect(() => subscribeSubagentViewerRequests(sessionId, (request) => {
    if (!sessionId || request.sessionId !== sessionId) return;
    const run = runs.find((item) => item.subagentId === request.childId);
    if (!run) return;
    subagentLiveStore.registerChild(sessionId, run.subagentId);
    subagentLiveStore.select(sessionId, run.subagentId);
    const next = openSideTab(
      state,
      "subagents",
      { id: "side_subagents" },
      undefined,
      terminalScope,
    );
    const dirtyCount = next.droppedIds.filter((id) => dirtyTabIds.includes(id)).length;
    if (dirtyCount > 0) {
      setBulkCloseConfirm({
        next,
        dirtyCount,
        totalCount: next.droppedIds.length,
        openSidePane: !paneActive,
      });
      return;
    }
    setState(next);
    if (!paneActive) onCloseSide();
  }), [dirtyTabIds, onCloseSide, paneActive, runs, sessionId, setState, state, terminalScope]);

  const requestBulkClose = useCallback(
    (action: BulkCloseAction, targetId: string) => {
      const planned = planBulkClose(
        state,
        action,
        targetId,
        dirtyTabIds,
        terminalScope,
      );
      if (planned.dirtyClosing.length === 0) {
        applyCloseState(planned.next);
        return;
      }
      const totalCount = visibleTabs.length - visibleSideTabs(planned.next.tabs, terminalScope).length;
      setBulkCloseConfirm({
        next: planned.next,
        dirtyCount: planned.dirtyClosing.length,
        totalCount,
      });
    },
    [applyCloseState, dirtyTabIds, state, terminalScope, visibleTabs],
  );

  useEffect(() => {
    if (!closeActiveRequest) return;
    const id = active?.id ?? visibleTabs[0]?.id;
    if (id) requestCloseSideTab(id);
    onCloseActiveRequestConsumed?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [closeActiveRequest]);

  const onClosePathResult = useCallback(
    (path: string, closed: boolean) => {
      const req = closePathRequest;
      if (!req || req.path !== path) {
        setClosePathRequest(null);
        return;
      }
      setClosePathRequest(null);
      if (closed) {
        applyCloseState(closeSideTab(state, req.sideTabId));
      }
    },
    [applyCloseState, closePathRequest, state],
  );

  /**
   * Browser / non-Tauri preview: ⌘W closes a focused terminal dock tab first,
   * otherwise the active side tab (same target as the desktop menu path).
   * Empty target is a no-op here — there is no host window close in web preview.
   * Desktop: File → Close (⌘W) is owned by the native app menu and routed
   * via `app://close-tab-or-window` (see useSideWorkbenchChrome).
   */
  useEffect(() => {
    if (!paneActive || api.isTauri()) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      if (isShortcutRecordingActive()) return;
      if (!isCloseSideTabChord(e)) return;
      const dockTarget = resolveFocusedTerminalDockClose(
        terminalDock,
        terminalScope,
        isTerminalDockElementFocused(
          document.querySelector(".sw-dock-term"),
          document.activeElement,
          terminalScope,
        ),
        visibleSideTabs(state.tabs, terminalScope).length > 0,
      );
      if (dockTarget) {
        e.preventDefault();
        e.stopImmediatePropagation();
        closeTerminalDockTabFor(terminalScope, dockTarget.tabId);
        if (dockTarget.collapseAside) onCloseSide();
        return;
      }
      const result = applySideStripClose(state, { scope: terminalScope });
      if (result.closeWindow || result.needsConfirm) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      const id = result.closedTabId;
      if (id) requestCloseSideTab(id);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [paneActive, state, requestCloseSideTab, terminalScope, terminalDock, onCloseSide]);

  const active = useMemo(
    () => activeSideTab({ ...state, tabs: visibleTabs }),
    [state, visibleTabs],
  );
  const splitTab = useMemo(
    () => resolveSideSplitTab(state, terminalScope),
    [state, terminalScope],
  );
  const splitCandidates = useMemo(
    () => sideSplitCandidates(state, terminalScope),
    [state, terminalScope],
  );
  const splitActive = !!active && !!splitTab;
  const splitRatioClamped = clampSideSplitRatio(splitRatio);
  const onSplitTab = useCallback(
    (tabId: string) => {
      setState(setSideSplitTab(state, tabId, terminalScope));
    },
    [setState, state, terminalScope],
  );
  const onCloseSplit = useCallback(() => {
    setState(setSideSplitTab(state, null, terminalScope));
  }, [setState, state, terminalScope]);
  const commitSplitRatio = useCallback((ratio: number) => {
    const clamped = clampSideSplitRatio(ratio);
    setSplitRatio(clamped);
    saveSideSplitRatio(clamped, splitStorage());
  }, []);
  const hasFileTabs = visibleTabs.some((t) => t.kind === "file");
  // One FilesWorkspace instance serves the visible file pane (primary or the
  // split secondary); all file tabs share its editor buffer state.
  const filePaneTab =
    splitActive && splitTab?.kind === "file"
      ? splitTab
      : active?.kind === "file"
        ? active
        : null;
  const filePaneSide: "primary" | "secondary" | null = filePaneTab
    ? filePaneTab.id === active?.id
      ? "primary"
      : "secondary"
    : null;
  const activeFilePath =
    filePaneTab?.kind === "file" ? (filePaneTab.path ?? null) : null;
  const activeFileLine =
    filePaneTab?.kind === "file" ? (filePaneTab.line ?? null) : null;
  const activeFileColumn =
    filePaneTab?.kind === "file" ? (filePaneTab.column ?? null) : null;

  const pick = useCallback(
    (kind: SidePickerKind) => {
      // The Terminal picker creates a shell beneath any panel already open.
      if (kind === "terminal") {
        newTerminalDockTabFor(terminalScope, dockMeta);
        return;
      }
      const next = openSideTabFromPicker(
        state,
        kind,
        { isGitProject },
        { ownerKey: terminalScope },
        terminalScope,
      );
      if ("created" in next) {
        setState(next);
      }
    },
    [state, isGitProject, setState, terminalScope, dockMeta],
  );

  const onTreeFileOpen = useCallback(
    (
      path: string,
      name: string,
      focus?: { line?: number | null; column?: number | null },
    ) => {
      setState(
        openSideTab(
          state,
          "file",
          {
            path,
            name,
            line: focus?.line ?? null,
            column: focus?.column ?? null,
          },
          undefined,
          terminalScope,
        ),
      );
    },
    [state, setState, terminalScope],
  );

  const onToggleExpand = useCallback(() => {
    const next = toggleSideExpanded(state);
    setState(next);
    onExpandedChange?.(next.expanded);
  }, [state, setState, onExpandedChange]);

  // Process-only plan tab: a plan to review auto-opens it (steps alone do
  // not), as does a real planFocusKey bump (open-in-resources / review gate).
  // Initial focusKey 0 is unused — must not steal the empty picker.
  const hasPlan = hasReviewablePlan(plan);
  useEffect(() => {
    const { open, nextLastFocusKey } = shouldOpenPlanSideTab({
      autoOpenEnabled: autoOpenPlanTab,
      hasPlan,
      focusKey: planFocusKey,
      lastFocusKey: lastPlanFocusKey.current,
    });
    lastPlanFocusKey.current = nextLastFocusKey;
    if (!open) return;
    setState(
      openSideTab(
        state,
        "plan",
        { name: "side.tab.plan" },
        undefined,
        terminalScope,
      ),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasPlan, planFocusKey, autoOpenPlanTab]);

  // Context open → ensure matching SideTab exists for file requests.
  // Opening a file hides the tree so the preview is full-width.
  useEffect(() => {
    if (!openRequest) return;
    if (openRequest.type === "file" && openRequest.path) {
      setState({
        ...openSideTab(
          state,
          "file",
          {
            path: openRequest.path,
            name: openRequest.title,
            line: openRequest.line,
            column: openRequest.column,
          },
          undefined,
          terminalScope,
        ),
        treeVisible: false,
      });
    } else if (openRequest.type === "url" && openRequest.url) {
      setState(
        openSideTab(
          state,
          "browser",
          {
            url: openRequest.url,
            title: openRequest.title,
            name: openRequest.title,
          },
          undefined,
          terminalScope,
        ),
      );
    } else if (openRequest.type === "changes") {
      // Session tool edits do not require git — always open Review (#998).
      setState(
        openSideTab(state, "review", undefined, undefined, terminalScope),
      );
      const focus = (openRequest.path || "").trim();
      if (focus) {
        setReviewFocusPath(focus);
        setReviewFocusToken((n) => n + 1);
      }
    }
    onOpenRequestConsumed?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openRequest]);

  const isInlinePanelKind = (tab: SideTab | null): tab is SideTab =>
    !!tab &&
    (tab.kind === "review" ||
      tab.kind === "plan" ||
      tab.kind === "tasks" ||
      tab.kind === "skills");
  const primaryPanel = isInlinePanelKind(active) ? active : null;
  const secondaryPanel =
    splitActive && isInlinePanelKind(splitTab) ? splitTab : null;
  const paneStyle = (side: "primary" | "secondary"): CSSProperties | undefined =>
    splitActive
      ? {
          flexGrow:
            side === "primary"
              ? splitRatioClamped
              : 1 - splitRatioClamped,
          flexBasis: 0,
        }
      : undefined;
  const renderPanel = (tab: SideTab): ReactNode => {
    if (tab.kind === "review") {
      return (
        <ReviewTab
          locale={locale}
          projectPath={projectPath}
          sessionChanges={sessionChanges}
          isGitProject={isGitProject}
          onOpenFile={onTreeFileOpen}
          focusPath={reviewFocusPathProp || reviewFocusPath}
          focusToken={
            reviewFocusTokenProp > 0
              ? reviewFocusTokenProp
              : reviewFocusToken
          }
          pinnedFocusPaths={reviewPinnedPaths}
        />
      );
    }
    if (tab.kind === "plan") {
      return (
        <PlanTab
          locale={locale}
          sessionId={sessionId}
          plan={plan}
          planFocusKey={planFocusKey}
          planChrome={planChrome}
          onApprovePlan={onApprovePlan}
          onRequestPlanChanges={onRequestPlanChanges}
          onDismissPlan={onDismissPlan}
          onOpenPlanHistory={onOpenPlanHistory}
        />
      );
    }
    if (tab.kind === "tasks") {
      return (
        <TasksTab
          locale={locale}
          projectPath={taskProjectPath}
          remote={!!sshAlias}
        />
      );
    }
    if (tab.kind === "skills") {
      return (
        <SkillsTab
          locale={locale}
          skills={skillInfos}
          loading={skillsLoading}
          hostError={skillsLoadError}
          sshAlias={sshAlias}
          onSelectSkill={(skill) => onSelectSkill?.(skill)}
        />
      );
    }
    return null;
  };

  const terminalOnly = terminalDock.open && visibleTabs.length === 0;
  const onSelectTerminalDockTab = useCallback(
    (scope: string, tabId: string) =>
      selectTerminalDockTabFor(scope, tabId),
    [],
  );
  const onCloseTerminalDockTab = useCallback(
    (scope: string, tabId: string) => {
      const next = closeTerminalDockTabFor(scope, tabId);
      if (
        scope === terminalScope &&
        !next.scopes[scope] &&
        visibleTabs.length === 0
      ) {
        onCloseSide();
      }
    },
    [terminalScope, visibleTabs.length, onCloseSide],
  );
  const onCloseTerminalDock = useCallback(() => {
    closeTerminalDockPanel();
    if (visibleTabs.length === 0) onCloseSide();
  }, [visibleTabs.length, onCloseSide]);

  return (
    <div
      className={
        "rp sw" +
        (state.expanded ? " sw--expanded" : "") +
        (terminalOnly ? " sw--terminal-only" : "")
      }
      data-testid="side-workbench"
      data-expanded={state.expanded ? "true" : "false"}
      data-terminal-only={terminalOnly ? "true" : undefined}
    >
      <SideTabBar
        locale={locale}
        tabs={visibleTabs}
        activeId={active?.id ?? null}
        isGitProject={isGitProject}
        projectPath={projectPath}
        expanded={state.expanded}
        dockComposer={dockComposer}
        dirtyFilePaths={dirtyPaths}
        onActivate={(id) => setState(setActiveSideTab(state, id))}
        onCloseTab={requestCloseSideTab}
        onCloseOtherTabs={(id) => requestBulkClose("others", id)}
        onCloseAllTabs={() =>
          requestBulkClose("all", active?.id ?? visibleTabs[0]?.id ?? "")
        }
        onCloseTabsToLeft={(id) => requestBulkClose("left", id)}
        onCloseTabsToRight={(id) => requestBulkClose("right", id)}
        onPickNew={pick}
        onToggleExpand={onToggleExpand}
        onToggleDockComposer={onToggleDockComposer}
        splitId={splitTab?.id ?? null}
        splitCandidates={splitCandidates}
        onSplitTab={onSplitTab}
        onCloseSplit={onCloseSplit}
        onToggleSide={onCloseSide}
        closeToggleInBar={closeToggleInBar}
      />

      <div
        className={"sw__content" + (splitActive ? " sw__content--split" : "")}
        data-split={splitActive ? "true" : undefined}
      >
        {visibleTabs.length === 0 || !active ? (
          <div className="rp__empty-state sw__empty" data-testid="side-empty">
            <SidePicker
              locale={locale}
              isGitProject={isGitProject}
              onPick={pick}
            />
          </div>
        ) : null}

        {hasFileTabs ? (
          <div
            className={
              "sw__files-host" +
              (splitActive && filePaneTab ? " sw__pane" : "") +
              (filePaneSide === "primary" ? " sw__pane--primary" : "") +
              (filePaneSide === "secondary" ? " sw__pane--secondary" : "")
            }
            hidden={!filePaneTab}
            aria-hidden={!filePaneTab}
            style={
              splitActive && filePaneTab
                ? {
                    flexGrow:
                      filePaneSide === "primary"
                        ? splitRatioClamped
                        : 1 - splitRatioClamped,
                    flexBasis: 0,
                  }
                : undefined
            }
          >
            <FilesWorkspace
              key={`${sshAlias || ""}:${projectPath || "orphan"}`}
              locale={locale}
              projectPath={projectPath}
              sshAlias={sshAlias}
              projectName={projectName}
              treeVisible={state.treeVisible}
              onTreeVisibleChange={(v) =>
                setState(setTreeVisible(state, v))
              }
              activePath={activeFilePath}
              activeLine={activeFileLine}
              activeColumn={activeFileColumn}
              onFileOpen={onTreeFileOpen}
              onDirtyPathsChange={setDirtyPaths}
              closePathRequest={
                closePathRequest
                  ? {
                      path: closePathRequest.path,
                      token: closePathRequest.token,
                    }
                  : null
              }
              onClosePathResult={onClosePathResult}
              paneActive={paneActive && !!filePaneTab}
              sessionChanges={sessionChanges}
            />
          </div>
        ) : null}

        <div
          className={
            "sw__pane sw__pane--primary" +
            (splitActive ? "" : " sw__pane--solo")
          }
          data-testid="side-pane-primary"
          hidden={!primaryPanel}
          aria-hidden={!primaryPanel}
          style={paneStyle("primary")}
        >
          {primaryPanel ? renderPanel(primaryPanel) : null}
        </div>

        {splitActive ? (
          <SideSplitResizer
            locale={locale}
            ratio={splitRatioClamped}
            onChange={setSplitRatio}
            onCommit={commitSplitRatio}
          />
        ) : null}

        {splitActive && secondaryPanel ? (
          <div
            className="sw__pane sw__pane--secondary"
            data-testid="side-pane-secondary"
            style={paneStyle("secondary")}
          >
            {renderPanel(secondaryPanel)}
          </div>
        ) : null}
        {/* Keep long-lived browser, terminal, and subagent views mounted across
            tab switches and session switches — even while the strip is empty
            for this session, other sessions' terminals must keep their PTY. */}
        {state.tabs
          .filter(
            (t) =>
              t.kind === "browser" ||
              t.kind === "terminal" ||
              t.kind === "subagents",
          )
          .map((tab) => {
            const isActive = active?.id === tab.id;
            // Hidden terminals belong to another chat session: never hand
            // them this session's project path (spawn cwd is bound already).
            const inScope = isSideTabVisibleInScope(tab, terminalScope);
            return (
              <div
                key={tab.id}
                className="sw__persist-host"
                hidden={!isActive}
                aria-hidden={!isActive}
                data-side-tab-id={tab.id}
                data-side-kind={tab.kind}
              >
                <SideTabBody
                  locale={locale}
                  tab={tab}
                  sessionId={sessionId}
                  projectPath={inScope ? projectPath : null}
                  sshAlias={inScope ? sshAlias : null}
                  active={paneActive && isActive}
                  onBrowserUrlChange={updateBrowserTab}
                />
              </div>
            );
          })}
      </div>

      <TerminalDock
        locale={locale}
        state={terminalDock}
        fill={terminalOnly}
        activeScope={terminalScope}
        paneActive={paneActive}
        onClose={onCloseTerminalDock}
        onSelectTab={onSelectTerminalDockTab}
        onCloseTab={onCloseTerminalDockTab}
        onHeightChange={setTerminalDockHeightPx}
      />

      <GlassModal
        open={!!bulkCloseConfirm}
        onClose={() => setBulkCloseConfirm(null)}
        title={tr("side.tabs.bulkCloseConfirmTitle")}
        size="sm"
        closeLabel={tr("common.close")}
        footer={
          <>
            <button
              type="button"
              className="btn btn--ghost"
              onClick={() => setBulkCloseConfirm(null)}
            >
              {tr("common.cancel")}
            </button>
            <button
              type="button"
              className="btn btn--solid btn--danger"
              data-testid="side-bulk-close-confirm"
              onClick={() => {
                const confirm = bulkCloseConfirm;
                setBulkCloseConfirm(null);
                if (confirm) {
                  applyCloseState(confirm.next);
                  if (confirm.openSidePane && !paneActive) onCloseSide();
                }
              }}
            >
              {tr("side.tabs.bulkCloseConfirmAction")}
            </button>
          </>
        }
      >
        <p className="rp-modal-copy">
          {tr("side.tabs.bulkCloseConfirm" as MessageKey, {
            dirty: String(bulkCloseConfirm?.dirtyCount ?? 0),
            total: String(bulkCloseConfirm?.totalCount ?? 0),
          })}
        </p>
      </GlassModal>
    </div>
  );
}

export function openSideWorkbenchFile(
  state: SideWorkbenchState,
  path: string,
  name?: string,
): SideWorkbenchState {
  return openSideTab(state, "file", { path, name });
}

export function openSideWorkbenchBrowser(
  state: SideWorkbenchState,
  url: string,
  title?: string,
): SideWorkbenchState {
  return openSideTab(state, "browser", { url, title, name: title });
}

export function openSideWorkbenchReview(
  state: SideWorkbenchState,
): SideWorkbenchState {
  return openSideTab(state, "review");
}

export function openSideWorkbenchSkills(
  state: SideWorkbenchState,
): SideWorkbenchState {
  return openSideTab(state, "skills");
}
