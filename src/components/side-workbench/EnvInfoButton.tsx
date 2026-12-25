/**
 * Main chrome `env` control — environment info panel entry.
 *
 * The panel is composed of independent duty blocks:
 * - `env/EnvOverviewBlock`   session / git overview rows (changes, local, branch, push)
 * - `env/EnvChangeRequestBlock` repository PR list, expanded CI checks, watches
 * - `env/EnvVarsBlock`       agent runtime environment variables (per chat)
 * - `env/EnvSubagentsBlock`  current chat's subagent runs
 * - `env/EnvBackgroundTasksBlock` long-running agent commands across chats
 *
 * A header pin switches to the chat-column dock (park with the right rail).
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { createT, type Locale } from "@/i18n";
import {
  IconClose,
  IconEnv,
  IconPin,
  IconPinOff,
} from "@/components/icons";
import { Tip } from "@/components/ui/tooltip";
import * as api from "@/lib/api";
import {
  loadEnvInfoPinnedPref,
  saveEnvInfoPinnedPref,
} from "@/lib/envInfoPinnedPref";
import { useFloatingMenu } from "@/lib/floatingMenu";
import { OPEN_PRESENCE_MS, useOpenPresence } from "@/lib/openPresence";
import { pathBaseName } from "@/lib/sessionChanges";
import { sessionEnvCount } from "@/lib/sessionEnv";
import type { AgentBackgroundTask } from "@/lib/agentBackgroundTaskStore";
import { EnvBackgroundTasksBlock } from "./env/EnvBackgroundTasksBlock";
import { EnvBlock } from "./env/EnvBlock";
import { EnvChangeRequestBlock } from "./env/EnvChangeRequestBlock";
import { EnvOverviewBlock } from "./env/EnvOverviewBlock";
import { EnvSubagentsBlock } from "./env/EnvSubagentsBlock";
import { EnvVarsBlock } from "./env/EnvVarsBlock";
import { useGitEnvSnapshot } from "./env/useGitEnvSnapshot";
import {
  useEnvComputers,
  type EnvComputerHostBridge,
} from "./env/useEnvComputers";
import type { EnvChangeSummary, EnvInfoJump } from "./env/types";
import { SshPathPickerModal } from "@/components/SshPathPickerModal";

export type { EnvChangeSummary, EnvInfoJump } from "./env/types";
export type { EnvComputerHostBridge } from "./env/useEnvComputers";

export type EnvInfoButtonProps = {
  locale: Locale | string;
  projectPath?: string | null;
  /** Short project label for the Local row (falls back to path basename). */
  projectName?: string | null;
  isGitProject?: boolean;
  /** Active chat session (agent runtime env vars). */
  sessionId?: string | null;
  /** SSH project alias; agent environment vars apply to local agents only. */
  sshAlias?: string | null;
  /** ACP TCP/API server address; local env vars cannot reach that agent. */
  acpServerAddr?: string | null;
  /** Optional +N/−M (or file count) from session/workspace summary. */
  changeSummary?: EnvChangeSummary | null;
  /** Optional branch override; when omitted, loaded from git status on open. */
  branch?: string | null;
  /** Right rail open — parks the dock instead of closing it. */
  asideOpen?: boolean;
  className?: string;
  onJump?: (jump: EnvInfoJump) => void;
  /** Chat rows for background-task owner labels. */
  sessions?: ReadonlyArray<{ id: string; title?: string | null }>;
  /** Jump to the chat owning a background task. */
  onOpenBackgroundTask?: (task: AgentBackgroundTask) => void;
  onTerminateBackgroundTask?: (task: AgentBackgroundTask) => void;
  onTerminateAllBackgroundTasks?: (tasks: AgentBackgroundTask[]) => void;
  /** Host bridge for the Local / SSH computer selector (switching chats/workspaces). */
  computerBridge?: EnvComputerHostBridge | null;
};

export function EnvInfoButton({
  locale,
  projectPath = null,
  projectName = null,
  isGitProject = false,
  sessionId = null,
  sshAlias = null,
  acpServerAddr = null,
  changeSummary = null,
  branch: branchProp = null,
  asideOpen = false,
  className = "",
  onJump,
  sessions = [],
  onOpenBackgroundTask,
  onTerminateBackgroundTask,
  onTerminateAllBackgroundTasks,
  computerBridge = null,
}: EnvInfoButtonProps) {
  const tr = useMemo(() => createT(locale as Locale), [locale]);
  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(loadEnvInfoPinnedPref);
  const [parked, setParked] = useState(false);
  const [activeEnvCount, setActiveEnvCount] = useState(0);
  const remoteAlias = (sshAlias || "").trim();
  const isRemoteProject = !!remoteAlias;
  // SSH and ACP TCP server modes cannot receive local agent env vars.
  const remoteProject =
    !!(sshAlias || "").trim() || !!(acpServerAddr || "").trim();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const asideOpenRef = useRef(asideOpen);
  const openRef = useRef(open);
  openRef.current = open;
  const pinnedRef = useRef(pinned);
  pinnedRef.current = pinned;
  const [host, setHost] = useState<HTMLElement | null>(null);

  const presence = useOpenPresence(
    open,
    true,
    pinned ? 320 : OPEN_PRESENCE_MS,
  );
  const { pos, style, settled } = useFloatingMenu({
    open: presence.mounted && !pinned,
    triggerRef,
    panelRef,
    onClose: () => {
      if (document.querySelector('[data-testid="env-computer-menu"]')) return;
      if (!pinnedRef.current) setOpen(false);
    },
    placement: "down",
    // Chrome trailing control: hang panel so right edges match the env icon.
    align: "end",
    fitContent: false,
    width: 380,
    minWidth: 360,
    estHeight: 440,
    gap: 6,
  });
  const entered = pinned
    ? presence.entered
    : Boolean(presence.entered && settled);

  const persistPinned = useCallback((next: boolean) => {
    setPinned(next);
    saveEnvInfoPinnedPref(next);
    if (!next) setParked(false);
    if (next) {
      // Pinning while the right rail is already open must park immediately:
      // the dock and the open aside cannot both take the chat column.
      if (asideOpenRef.current) setParked(true);
      setOpen(true);
    }
  }, []);

  useLayoutEffect(() => {
    const el = document.querySelector(".main");
    setHost(el instanceof HTMLElement ? el : null);
  }, []);

  // Active-env indicator: saved agent environment variables show a count badge on the
  // entry even while the panel is closed. Host-only; remote projects inject
  // no local env.
  useEffect(() => {
    const sid = (sessionId || "").trim();
    if (!sid || remoteProject || !api.isTauri()) {
      setActiveEnvCount(0);
      return;
    }
    let cancelled = false;
    void api
      .sessionEnvGet(sid)
      .then((view) => {
        if (cancelled) return;
        setActiveEnvCount(sessionEnvCount(view?.vars));
      })
      .catch(() => {
        if (!cancelled) setActiveEnvCount(0);
      });
    return () => {
      cancelled = true;
    };
  }, [remoteProject, sessionId]);

  useLayoutEffect(() => {
    const wasAsideOpen = asideOpenRef.current;
    const wasPanelOpen = openRef.current;
    asideOpenRef.current = asideOpen;
    openRef.current = open;
    if (!open || !pinned) {
      setParked(false);
      return;
    }
    if (asideOpen && (!wasAsideOpen || !wasPanelOpen)) setParked(true);
    if (wasAsideOpen && !asideOpen) setParked(false);
  }, [asideOpen, open, pinned]);

  useEffect(() => {
    if (!presence.mounted || !pinned) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      const target = e.target as HTMLElement | null;
      if (
        target?.closest?.("input, textarea, select, [contenteditable='true']")
      ) {
        return;
      }
      if (document.querySelector('[data-testid="env-computer-menu"]')) return;
      if (document.querySelector(".overlay .modal")) return;
      setOpen(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [presence.mounted, pinned]);

  const panelActive = presence.mounted && !(pinned && parked);

  const localLabel = useMemo(() => {
    const named = (projectName || "").trim();
    if (isRemoteProject) return named || remoteAlias;
    if (named) return named;
    const path = (projectPath || "").trim();
    if (!path) return "";
    return pathBaseName(path) || path;
  }, [isRemoteProject, projectName, projectPath, remoteAlias]);

  const snap = useGitEnvSnapshot({
    active: panelActive,
    projectPath,
    isGitProject,
    branchProp,
    sshAlias: remoteAlias || null,
  });

  const branchName = isRemoteProject
    ? ""
    : (branchProp || "").trim() || (snap.branch || "").trim();
  const branchLabel = branchName || tr("side.env.branch");

  const changesRight = useMemo((): ReactNode => {
    if (isRemoteProject) return null;
    const add = changeSummary?.add;
    const del = changeSummary?.del;
    if (
      changeSummary &&
      typeof add === "number" &&
      typeof del === "number" &&
      (add > 0 || del > 0)
    ) {
      return (
        <span className="sw-env-menu__delta" data-testid="env-changes-delta">
          <span className="sw-env-menu__add">+{add}</span>
          <span className="sw-env-menu__del">−{del}</span>
        </span>
      );
    }
    const files =
      changeSummary?.fileCount && changeSummary.fileCount > 0
        ? changeSummary.fileCount
        : snap.dirtyCount;
    if (files > 0) {
      return (
        <span className="sw-env-menu__right-text" data-testid="env-changes-files">
          {tr("changes.count", { n: String(files) })}
        </span>
      );
    }
    return null;
  }, [changeSummary, isRemoteProject, snap.dirtyCount, tr]);

  const gitReady = !isRemoteProject && (snap.isGit || isGitProject);

  const closeEnvPanel = useCallback(() => {
    if (!pinned) setOpen(false);
  }, [pinned]);

  const computers = useEnvComputers({
    active: panelActive,
    tr,
    bridge: computerBridge,
    onSwitched: closeEnvPanel,
  });

  const handleJump = useCallback(
    (jump: EnvInfoJump) => {
      if (!pinned) setOpen(false);
      onJump?.(jump);
    },
    [onJump, pinned],
  );

  const openExternal = useCallback((url: string) => {
    void api.openExternalUrl(url).catch(() => undefined);
  }, []);

  const handlePanelNavigate = useCallback(() => {
    if (!pinned) setOpen(false);
  }, [pinned]);

  const panel = (
    <div
      ref={panelRef}
      className={
        pinned
          ? "sw-env-menu" +
            (entered ? " is-open" : "") +
            (parked ? " is-parked" : "")
          : "sw-env-menu menu-panel" + (entered ? " is-open" : "")
      }
      style={pinned ? undefined : style}
      role="dialog"
      aria-label={tr("side.envTitle")}
      data-testid="env-info-menu"
      data-env-mode={pinned ? "dock" : "dropdown"}
    >
      <div className="sw-env-menu__head">
        <span className="sw-env-menu__title">{tr("side.envTitle")}</span>
        <div className="sw-env-menu__actions">
          <button
            type="button"
            className={
              "chrome-btn sw-env-menu__pin" + (pinned ? " is-on" : "")
            }
            aria-label={pinned ? tr("side.env.unpin") : tr("side.env.pin")}
            aria-pressed={pinned}
            data-testid="env-info-pin"
            onClick={(e) => {
              e.stopPropagation();
              persistPinned(!pinned);
            }}
          >
            {pinned ? <IconPinOff size={14} /> : <IconPin size={14} />}
          </button>
          {pinned ? (
            <button
              type="button"
              className="chrome-btn sw-env-menu__close"
              aria-label={tr("common.close")}
              data-testid="env-info-close"
              onClick={() => setOpen(false)}
            >
              <IconClose size={14} />
            </button>
          ) : null}
        </div>
      </div>
      <div className="sw-env-menu__body">
        <EnvBlock
          title={tr("side.env.sectionWorkspace")}
          testId="env-block-workspace"
        >
          <EnvOverviewBlock
            tr={tr}
            localLabel={localLabel}
            projectPath={projectPath}
            sshAlias={remoteAlias || null}
            branchLabel={branchLabel}
            branchName={branchName}
            changesRight={changesRight}
            gitReady={gitReady}
            onJump={handleJump}
            computers={computers}
            envPanelRef={panelRef}
            panelActive={panelActive}
            onClosePanel={closeEnvPanel}
          />
        </EnvBlock>
        <EnvChangeRequestBlock
          locale={locale}
          active={panelActive}
          sessionId={sessionId}
          projectPath={projectPath}
          isGitProject={gitReady}
          sshAlias={remoteAlias || null}
          onOpenExternal={openExternal}
        />
        <EnvVarsBlock
          locale={locale}
          active={panelActive}
          sessionId={sessionId}
          remote={remoteProject}
          onCountChange={setActiveEnvCount}
        />
        <EnvSubagentsBlock
          locale={locale}
          sessionId={sessionId}
          onNavigate={handlePanelNavigate}
        />
        <EnvBackgroundTasksBlock
          locale={locale}
          currentSessionId={sessionId}
          sessions={sessions}
          onOpenTask={onOpenBackgroundTask}
          onTerminateTask={onTerminateBackgroundTask}
          onTerminateAllTasks={onTerminateAllBackgroundTasks}
          onNavigate={handlePanelNavigate}
        />
      </div>
    </div>
  );

  const overlay =
    presence.mounted && (pinned ? host : pos)
      ? createPortal(
          pinned ? (
            <div
              className="sw-env-dock"
              aria-hidden={parked || !entered}
              inert={parked || !entered ? true : undefined}
            >
              {panel}
            </div>
          ) : (
            panel
          ),
          pinned && host ? host : document.body,
        )
      : null;

  const envButtonLabel =
    activeEnvCount > 0
      ? tr("side.env.activeVarsTip", { count: String(activeEnvCount) })
      : tr("side.env");

  return (
    <>
      <Tip label={envButtonLabel}>
        <button
          ref={triggerRef}
          type="button"
          className={
            "chrome-btn main__pane-toggle sw-env-btn" +
            (activeEnvCount > 0 ? " has-active-env" : "") +
            (open ? " is-on" : "") +
            (className ? ` ${className}` : "")
          }
          aria-label={envButtonLabel}
          aria-expanded={open}
          data-testid="env-info-button"
          data-active-env={activeEnvCount > 0 ? String(activeEnvCount) : undefined}
          onClick={() => setOpen((v) => !v)}
        >
          <IconEnv size={16} />
          {activeEnvCount > 0 ? (
            <span
              className="sw-env-btn__badge"
              aria-hidden
              data-testid="env-active-badge"
            >
              {activeEnvCount}
            </span>
          ) : null}
        </button>
      </Tip>
      {overlay}
      {computers.pickerAlias ? (
        <SshPathPickerModal
          open
          alias={computers.pickerAlias}
          initialPath={
            remoteAlias === computers.pickerAlias ? (projectPath || "") : ""
          }
          t={(key, vars) => tr(key as Parameters<typeof tr>[0], vars)}
          onClose={computers.closePicker}
          onOpen={(path) => {
            if (!pinned) setOpen(false);
            void computers.openRemotePath(path);
          }}
        />      ) : null}
    </>
  );
}
