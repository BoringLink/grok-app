/**
 * Side Workbench chrome: tabs, dock composer, Review focus, close-tab.
 * Host fills {@link SideWorkbenchChromeHost} in place so aside/open/toast
 * verbs stay late-bound. Session file-change lists stay on the host.
 */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";
import { createT } from "@/i18n";
import type { ResourceOpenTarget } from "@/components/resource-viewer/types";
import { sideBrowserWebviewLabel } from "@/components/EmbeddedBrowser";
import * as api from "@/lib/api";
import { APP_CLOSE_TAB_OR_WINDOW_EVENT } from "@/lib/confirmQuit";
import { pinReviewFocusPath } from "@/lib/reviewFocusPaths";
import { applySideContextOpen } from "@/lib/sideContextOpen";
import { isSideDockComposerActive } from "@/lib/sideFloatComposer";
import {
  applySideStripClose,
  closeSideTab,
  closeSessionTerminalTabs,
  emptySideWorkbenchState,
  focusSideWorkbenchScope,
  openSideTab,
  openSideTabFromPicker,
  SIDE_TABS_MAX,
  sessionTerminalScopeKey,
  terminalScopeKey,
  visibleSideTabs,
  type SideTab,
  type SidePickerKind,
  type SideWorkbenchState,
} from "@/lib/sideWorkbench";
import {
  isTerminalDockElementFocused,
  resolveFocusedTerminalDockClose,
} from "@/lib/terminalDock";
import { useSideWorkbenchProjectIsolation } from "@/hooks/useSideWorkbenchProjectIsolation";
import {
  closeTerminalDockTabFor,
  getTerminalDockState,
  newTerminalDockTabFor,
  removeTerminalDockScopesOf,
} from "@/lib/terminalDockStore";

type TFn = ReturnType<typeof createT>;

export type SideReviewFocus = {
  path: string;
  token: number;
  pinnedPaths: string[];
};

export type SideWorkbenchChromeHost = {
  tr: TFn;
  showToast: (msg: string, ms?: number) => void;
  openAsidePane: () => void;
  /** Collapse the aside without toggling it back open when already collapsed. */
  closeAsidePane?: () => void;
  setResourceOpenTarget: Dispatch<SetStateAction<ResourceOpenTarget | null>>;
  setPlanFocusKey: Dispatch<SetStateAction<number>>;
  asideCollapsed: () => boolean;
};

function emptyHost(): SideWorkbenchChromeHost {
  const noop = () => {};
  return {
    tr: ((k: string) => k) as TFn,
    showToast: noop,
    openAsidePane: noop,
    setResourceOpenTarget: noop,
    setPlanFocusKey: noop,
    asideCollapsed: () => true,
  };
}

export function createSideWorkbenchChromeHost(): SideWorkbenchChromeHost {
  return emptyHost();
}

export function useSideWorkbenchChrome(opts: {
  hostRef: MutableRefObject<SideWorkbenchChromeHost>;
  projectId: string | null | undefined;
  projectPath: string | null;
  sshAlias?: string | null;
  /** Open chat session — terminals are grouped per session. */
  sessionId?: string | null;
  asideCollapsed: boolean;
  phoneLayout: boolean;
  resourceOpenTarget: ResourceOpenTarget | null;
}) {
  const hostRef = opts.hostRef;
  const [sideWorkbench, setSideWorkbench] = useState<SideWorkbenchState>(
    emptySideWorkbenchState,
  );
  const sideWorkbenchRef = useRef(sideWorkbench);
  sideWorkbenchRef.current = sideWorkbench;
  const terminalScope = terminalScopeKey({
    sessionId: opts.sessionId,
    projectPath: opts.projectPath,
  });
  const terminalScopeRef = useRef(terminalScope);
  terminalScopeRef.current = terminalScope;
  const [closeActiveSideRequest, setCloseActiveSideRequest] = useState<{
    token: number;
  } | null>(null);
  const closeActiveSideTokenRef = useRef(0);
  const [sideDockComposer, setSideDockComposer] = useState(false);
  const [sideDockComposerH, setSideDockComposerH] = useState(0);
  const [sideIsGitProject, setSideIsGitProject] = useState(false);
  const [reviewFocus, setReviewFocus] = useState<SideReviewFocus | null>(null);
  const planOpenedAsideRef = useRef(false);

  useSideWorkbenchProjectIsolation(
    opts.projectId,
    terminalScope,
    sideWorkbench,
    setSideWorkbench,
  );

  // Session switches inside one project do not change the project slice; move
  // the active tab onto the new session's terminals (all PTYs stay mounted).
  const activeScopeRef = useRef(terminalScope);
  useEffect(() => {
    if (activeScopeRef.current === terminalScope) return;
    activeScopeRef.current = terminalScope;
    setSideWorkbench((s) => focusSideWorkbenchScope(s, terminalScope));
  }, [terminalScope, setSideWorkbench]);

  useEffect(() => {
    const path = opts.projectPath?.trim();
    if (opts.sshAlias?.trim()) {
      setSideIsGitProject(false);
      return;
    }
    if (!path) {
      setSideIsGitProject(false);
      return;
    }
    let cancelled = false;
    void api
      .gitStatus(path)
      .then((r) => {
        if (!cancelled) setSideIsGitProject(!!r?.available);
      })
      .catch(() => {
        if (!cancelled) setSideIsGitProject(false);
      });
    return () => {
      cancelled = true;
    };
  }, [opts.projectPath, opts.sshAlias]);

  useEffect(() => {
    const target = opts.resourceOpenTarget;
    if (!target) return;
    if (!opts.asideCollapsed) return;
    const h = hostRef.current;
    const result = applySideContextOpen(sideWorkbench, target, {
      isGitProject: sideIsGitProject,
      scope: terminalScopeRef.current,
    });
    const skipNotGitToast =
      target.type === "changes" && !!(target.path || "").trim();
    if (result.noticeKey && !skipNotGitToast) {
      h.showToast(h.tr(result.noticeKey), 2400);
    }
    if (result.needAsideOpen) {
      setSideWorkbench(result.state);
      h.openAsidePane();
      return;
    }
    h.setResourceOpenTarget(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- consume once per target
  }, [opts.resourceOpenTarget, opts.asideCollapsed]);

  useEffect(() => {
    if (sideWorkbench.expanded) return;
    setSideDockComposer(false);
    setSideDockComposerH(0);
  }, [sideWorkbench.expanded]);

  const openSkills = useCallback(() => {
    setSideWorkbench((s) =>
      openSideTab(s, "skills", undefined, undefined, terminalScopeRef.current),
    );
    hostRef.current.openAsidePane();
  }, [hostRef]);

  const openPlan = useCallback(() => {
    planOpenedAsideRef.current = true;
    setSideWorkbench((s) =>
      openSideTab(
        s,
        "plan",
        { name: "side.tab.plan" },
        undefined,
        terminalScopeRef.current,
      ),
    );
    hostRef.current.openAsidePane();
    hostRef.current.setPlanFocusKey((k) => k + 1);
  }, [hostRef]);

  const openPicker = useCallback(
    (kind: SidePickerKind) => {
      // Terminals open in the bottom dock beneath the open panel so a file or
      // browser panel stays usable in parallel (top/bottom split); with no
      // other panel open the dock fills the pane.
      if (kind === "terminal") {
        newTerminalDockTabFor(terminalScopeRef.current, {
          projectPath: opts.projectPath,
          sshAlias: opts.sshAlias ?? null,
        });
        hostRef.current.openAsidePane();
        return;
      }
      setSideWorkbench((s) => {
        const next = openSideTabFromPicker(
          s,
          kind,
          { isGitProject: sideIsGitProject },
          { ownerKey: terminalScopeRef.current },
          terminalScopeRef.current,
        );
        if (!("created" in next)) return s;
        return next;
      });
      hostRef.current.openAsidePane();
    },
    [hostRef, opts.projectPath, opts.sshAlias, sideIsGitProject],
  );

  const openReview = useCallback(() => {
    setSideWorkbench((s) =>
      openSideTab(s, "review", undefined, undefined, terminalScopeRef.current),
    );
    hostRef.current.openAsidePane();
  }, [hostRef]);

  const focusReviewPath = useCallback((path: string) => {
    const p = path.trim();
    if (!p) return;
    setReviewFocus((prev) => ({
      path: p,
      token: (prev?.token ?? 0) + 1,
      pinnedPaths: pinReviewFocusPath(prev?.pinnedPaths ?? [], p),
    }));
  }, []);

  const onAsideCloseExtras = useCallback(() => {
    planOpenedAsideRef.current = false;
    setSideWorkbench((s) => (s.expanded ? { ...s, expanded: false } : s));
    setSideDockComposer(false);
  }, []);

  const onExpandedChange = useCallback(
    (expanded: boolean) => {
      if (opts.phoneLayout) return;
      if (!expanded) setSideDockComposer(false);
    },
    [opts.phoneLayout],
  );

  const toggleDockComposer = useCallback(() => {
    setSideDockComposer((on) => !on);
  }, []);

  const consumeCloseActive = useCallback(() => {
    setCloseActiveSideRequest(null);
  }, []);

  /**
   * End of a chat's lifetime (delete / archive): drop its terminal tabs so
   * every PTY bound to that session is killed with the chat.
   */
  const closeSessionTerminals = useCallback(
    (sessionIds: Iterable<string>) => {
      const ids = Array.from(sessionIds);
      const scopes = ids
        .map((id) => sessionTerminalScopeKey(id))
        .filter(Boolean);
      removeTerminalDockScopesOf(scopes, terminalScopeRef.current);
      setSideWorkbench((s) => {
        const next = closeSessionTerminalTabs(s, ids);
        if (next === s) return s;
        // Keep focus inside the live session when it owned the active shell.
        return focusSideWorkbenchScope(next, terminalScopeRef.current);
      });
    },
    [],
  );

  const closeSideTabOrWindow = useCallback(() => {
    const s = sideWorkbenchRef.current;
    const scope = terminalScopeRef.current;
    const asideCollapsed = hostRef.current.asideCollapsed();
    // 终端获得焦点时优先关闭当前终端标签；最后一个标签关闭且无其他侧边标签时收起面板。
    const dockTarget = !asideCollapsed
      ? resolveFocusedTerminalDockClose(
          getTerminalDockState(),
          scope,
          isTerminalDockElementFocused(
            document.querySelector(".sw-dock-term"),
            document.activeElement,
            scope,
          ),
          visibleSideTabs(s.tabs, scope).length > 0,
        )
      : null;
    if (dockTarget) {
      closeTerminalDockTabFor(scope, dockTarget.tabId);
      if (dockTarget.collapseAside) {
        if (hostRef.current.closeAsidePane) hostRef.current.closeAsidePane();
        else hostRef.current.openAsidePane();
      }
      return;
    }
    const result = applySideStripClose(s, {
      asideCollapsed,
      scope,
    });
    if (result.closeWindow) {
      void (async () => {
        try {
          const { getCurrentWindow } = await import("@tauri-apps/api/window");
          await getCurrentWindow().close();
        } catch (e) {
          console.warn("close window after empty side tabs failed", e);
        }
      })();
      return;
    }
    closeActiveSideTokenRef.current += 1;
    setCloseActiveSideRequest({ token: closeActiveSideTokenRef.current });
  }, [hostRef]);

  useEffect(() => {
    if (!api.isTauri()) return;
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    void (async () => {
      try {
        unlisten = await api.listen(APP_CLOSE_TAB_OR_WINDOW_EVENT, () => {
          closeSideTabOrWindow();
        });
        if (cancelled) unlisten();
      } catch (e) {
        console.warn("close-tab-or-window listener failed", e);
      }
    })();
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [closeSideTabOrWindow]);

  useEffect(() => {
    if (!api.isTauri()) return;
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    void api.listen<{ url?: string; newTab?: boolean }>("side-browser://agent-open", (payload) => {
      const url = payload?.url?.trim();
      if (!url) return;
      if (payload.newTab) {
        const id = `agent-browser-${crypto.randomUUID()}`;
        const tab: SideTab = { id, kind: "browser", url, name: url };
        setSideWorkbench((state) => ({
          ...state,
          tabs: [tab, ...state.tabs].slice(0, SIDE_TABS_MAX),
          activeId: id,
        }));
      } else {
        setSideWorkbench((state) => openSideTab(state, "browser", {
          url,
          name: url,
        }, undefined, terminalScopeRef.current));
      }
      hostRef.current.openAsidePane();
    }).then((off) => {
      if (cancelled) off();
      else unlisten = off;
    }).catch((error) => console.warn("agent browser-open listener failed", error));
    return () => { cancelled = true; unlisten?.(); };
  }, [hostRef]);

  // 页面请求新窗口（`target="_blank"` / `window.open`）：宿主拒绝自己开窗（wry 会盖住整个
  // 应用并 abort），改由这里新开一个浏览器标签并切过去——浏览器里点链接就是这个行为。
  useEffect(() => {
    if (!api.isTauri()) return;
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    void api.listen<api.SideBrowserPopupOpenEvent>("side-browser://popup-open", (payload) => {
      const url = payload?.url?.trim();
      if (!url) return;
      const id = `popup-browser-${crypto.randomUUID()}`;
      const tab: SideTab = {
        id,
        kind: "browser",
        url,
        name: url,
        ...(payload.label ? { webviewLabel: payload.label } : {}),
      };
      setSideWorkbench((state) => ({
        ...state,
        tabs: [tab, ...state.tabs].slice(0, SIDE_TABS_MAX),
        activeId: id,
      }));
      hostRef.current.openAsidePane();
    }).then((off) => {
      if (cancelled) off();
      else unlisten = off;
    }).catch((error) => console.warn("popup browser-open listener failed", error));
    return () => { cancelled = true; unlisten?.(); };
  }, [hostRef]);

  useEffect(() => {
    if (!api.isTauri()) return;
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    void api.listen<api.SideBrowserClosedEvent>("side-browser://closed", (payload) => {
      const label = payload?.label;
      if (!label) return;
      setSideWorkbench((state) => {
        const tab = state.tabs.find(
          (candidate) =>
            candidate.kind === "browser" &&
            (candidate.webviewLabel ?? sideBrowserWebviewLabel(candidate.id)) === label,
        );
        return tab ? closeSideTab(state, tab.id) : state;
      });
    }).then((off) => {
      if (cancelled) off();
      else unlisten = off;
    }).catch((error) => console.warn("side-browser closed listener failed", error));
    return () => { cancelled = true; unlisten?.(); };
  }, []);

  useEffect(() => {
    const active = sideWorkbench.tabs.find((tab) => tab.id === sideWorkbench.activeId);
    if (active?.kind === "browser") {
      void api.sideBrowserReportActive(
        active.webviewLabel ?? sideBrowserWebviewLabel(active.id),
      ).catch((error) => console.warn("report active browser tab failed", error));
    }
  }, [sideWorkbench.activeId, sideWorkbench.tabs]);

  const sideDockActive = isSideDockComposerActive({
    expanded: sideWorkbench.expanded,
    dockComposer: sideDockComposer,
    phoneLayout: opts.phoneLayout,
  });

  return {
    sideWorkbench,
    setSideWorkbench,
    sideWorkbenchRef,
    closeActiveSideRequest,
    sideDockComposer,
    setSideDockComposer,
    sideDockComposerH,
    setSideDockComposerH,
    sideIsGitProject,
    reviewFocus,
    setReviewFocus,
    planOpenedAsideRef,
    sideDockActive,
    openSkills,
    openPlan,
    openPicker,
    openReview,
    focusReviewPath,
    onAsideCloseExtras,
    onExpandedChange,
    toggleDockComposer,
    consumeCloseActive,
    closeSessionTerminals,
    closeSideTabOrWindow,
  };
}
