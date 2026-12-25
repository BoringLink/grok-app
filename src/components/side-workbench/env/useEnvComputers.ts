/**
 * Loads SSH hosts (`ssh_list_hosts`) while the Env panel is open and switches
 * the workspace between this computer and an SSH host folder.
 *
 * Existing chats move through `session_move_to_project` (the same Host write
 * path as *Move chat*). Untrusted targets always confirm trust first via the
 * in-app dialog; persisted chats then confirm the cwd move (`session.move.confirm`)
 * before the host drops the old agent process. Draft chats (no persisted session
 * row) bind `activeProject` directly once the folder is trusted.
 */

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import type { createT } from "@/i18n";
import * as api from "@/lib/api";
import type { AppDialog } from "@/lib/app/appDialogTypes";
import {
  normalizeProject,
  normalizeProjectId,
  projectDisplayName,
  type Project,
  type SessionRow,
} from "@/lib/app/sidebarModels";
import {
  applySessionMoveMeta,
  classifySessionMoveError,
  sessionMoveErrorKey,
} from "@/lib/sessionMoveProject";
import { envComputerSwitchErrorKey } from "./envComputerModel";

type Tr = ReturnType<typeof createT>;

/** Host callbacks supplied by `AppWorkbench` through `WorkbenchMain`. */
export type EnvComputerHostBridge = {
  sessionId: string | null;
  activeProject: Project | null;
  sessions: SessionRow[];
  setSessions: Dispatch<SetStateAction<SessionRow[]>>;
  setActiveProject: Dispatch<SetStateAction<Project | null>>;
  setExpandedProjects: Dispatch<SetStateAction<Record<string, boolean>>>;
  setAppDialog: (dialog: AppDialog) => void;
  showToast: (text: string, ms?: number) => void;
  refreshSessions: () => Promise<void>;
  refreshProjects: () => Promise<void>;
  resetLiveAfterMove: (sessionId: string) => void;
};

export type UseEnvComputersOptions = {
  active: boolean;
  tr: Tr;
  bridge: EnvComputerHostBridge | null;
  onSwitched?: () => void;
};

export function useEnvComputers({
  active,
  tr,
  bridge,
  onSwitched,
}: UseEnvComputersOptions) {
  const [list, setList] = useState<api.SshListResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const [switching, setSwitching] = useState(false);
  const [switchError, setSwitchError] = useState<string | null>(null);
  const [pickerAlias, setPickerAlias] = useState<string | null>(null);
  const genRef = useRef(0);
  const mountedRef = useRef(true);
  const bridgeRef = useRef(bridge);
  bridgeRef.current = bridge;
  const onSwitchedRef = useRef(onSwitched);
  onSwitchedRef.current = onSwitched;
  const switchingRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const desktop = api.isDesktopHost();

  useEffect(() => {
    if (!active) return;
    const gen = ++genRef.current;
    if (!desktop) {
      setList(null);
      setLoading(false);
      setLoadError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    api
      .sshListHosts()
      .then((result) => {
        if (cancelled || gen !== genRef.current) return;
        setList(result);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (cancelled || gen !== genRef.current) return;
        setList(null);
        setLoading(false);
        setLoadError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
      genRef.current += 1;
    };
  }, [active, desktop, reloadToken]);

  const retry = useCallback(() => setReloadToken((n) => n + 1), []);

  const formatError = useCallback(
    (err: unknown): string => {
      const mapped = envComputerSwitchErrorKey(err);
      return tr(mapped.key, mapped.vars);
    },
    [tr],
  );

  const reportFailure = useCallback((err: unknown) => {
    const message = formatError(err);
    if (mountedRef.current) setSwitchError(message);
    bridgeRef.current?.showToast(message, 4500);
  }, [formatError]);

  const finishSwitching = useCallback(() => {
    switchingRef.current = false;
    if (mountedRef.current) setSwitching(false);
  }, []);

  const applyLocalProjectBinding = useCallback((project: Project) => {
    const b = bridgeRef.current;
    if (!b) return;
    b.setActiveProject(project);
    b.setExpandedProjects((prev) => ({ ...prev, [project.id]: true }));
    if (mountedRef.current) onSwitchedRef.current?.();
  }, []);

  const openMoveConfirm = useCallback(
    (project: Project, row: SessionRow) => {
      const b = bridgeRef.current;
      if (!b) return;
      b.setAppDialog({
        kind: "confirm",
        title: tr("session.move.title"),
        message: tr("session.move.confirm", {
          name: (row.title || tr("session.untitled")).trim(),
          project: projectDisplayName(project, tr),
        }),
        confirmLabel: tr("session.move.action"),
        onConfirm: async () => {
          const cur = bridgeRef.current;
          if (!cur) return;
          // Re-check the target session still exists before dropping its agent.
          const targetPid = normalizeProjectId(project.id);
          switchingRef.current = true;
          if (mountedRef.current) setSwitching(true);
          try {
            await api.sessionMoveToProject(row.id, targetPid);
            cur.setSessions((list) =>
              list.map((s) =>
                s.id === row.id ? applySessionMoveMeta(s, targetPid) : s,
              ),
            );
            cur.setActiveProject(project);
            cur.setExpandedProjects((prev) => ({ ...prev, [project.id]: true }));
            cur.resetLiveAfterMove(row.id);
            await cur.refreshSessions();
            await cur.refreshProjects();
            cur.showToast(
              tr("session.move.ok", {
                name: (row.title || tr("session.untitled")).trim(),
                project: projectDisplayName(project, tr),
              }),
              3200,
            );
            if (mountedRef.current) onSwitchedRef.current?.();
          } catch (err) {
            const kind = classifySessionMoveError(err);
            const message =
              kind === "other"
                ? formatError(err)
                : tr(sessionMoveErrorKey(kind), {
                    name: projectDisplayName(project, tr),
                  });
            if (mountedRef.current) setSwitchError(message);
            cur.showToast(message, 4500);
          } finally {
            finishSwitching();
          }
        },
      });
    },
    [finishSwitching, formatError, tr],
  );

  const commitSwitch = useCallback(
    async (project: Project) => {
      const b = bridgeRef.current;
      if (!b) {
        finishSwitching();
        return;
      }
      await b.refreshProjects();
      const sid = (b.sessionId || "").trim();
      const row = sid ? b.sessions.find((s) => s.id === sid) : undefined;

      // Draft chat (no persisted session row): bind after ensuring trust.
      if (!row) {
        if (!project.trusted) {
          b.setAppDialog({
            kind: "confirm",
            title: tr("project.trustTitle"),
            message: tr("project.trustConfirm", {
              name: project.name,
              path: project.path,
            }),
            confirmLabel: tr("project.trustToSend", { name: project.name }),
            onConfirm: async () => {
              try {
                await api.projectTrust(project.id);
                applyLocalProjectBinding({ ...project, trusted: true });
              } catch (err) {
                reportFailure(err);
              }
            },
          });
          return;
        }
        applyLocalProjectBinding(project);
        return;
      }

      const targetPid = normalizeProjectId(project.id);
      if (normalizeProjectId(row.projectId) === targetPid) {
        b.setActiveProject(project);
        return;
      }

      if (!project.trusted) {
        b.setAppDialog({
          kind: "confirm",
          title: tr("project.trustTitle"),
          message: tr("project.trustConfirm", {
            name: project.name,
            path: project.path,
          }),
          confirmLabel: tr("project.trustToSend", { name: project.name }),
          onConfirm: async () => {
            try {
              await api.projectTrust(project.id);
              // Moving a persisted chat resets agent identity: confirm after trust.
              openMoveConfirm({ ...project, trusted: true }, row);
            } catch (err) {
              reportFailure(err);
            }
          },
        });
        return;
      }

      openMoveConfirm(project, row);
    },
    [applyLocalProjectBinding, finishSwitching, openMoveConfirm, reportFailure, tr],
  );

  const chooseLocal = useCallback(async () => {
    const b = bridgeRef.current;
    if (!b || switchingRef.current) return;
    const activeSsh = (b.activeProject?.sshAlias || "").trim();
    if (!activeSsh) return;
    if (!api.isDesktopHost()) {
      const message = tr("side.env.computerHostOnly");
      setSwitchError(message);
      b.showToast(message, 4000);
      return;
    }
    switchingRef.current = true;
    setSwitching(true);
    setSwitchError(null);
    try {
      const path = await api.pickDirectory();
      if (!path) return;
      const project = normalizeProject((await api.projectAdd(path, false)) as Project);
      await commitSwitch(project);
    } catch (err) {
      reportFailure(err);
    } finally {
      finishSwitching();
    }
  }, [commitSwitch, finishSwitching, reportFailure, tr]);

  const chooseSshHost = useCallback((alias: string) => {
    if (switchingRef.current) return;
    const clean = alias.trim();
    if (!clean) return;
    setSwitchError(null);
    setPickerAlias(clean);
  }, []);

  const openRemotePath = useCallback(
    async (alias: string, path: string) => {
      const b = bridgeRef.current;
      const cleanAlias = (alias || "").trim();
      const cleanPath = path.trim();
      if (!b || !cleanAlias || !cleanPath) return;
      setPickerAlias(null);
      const currentPath = (b.activeProject?.path || "").trim();
      if (b.activeProject?.sshAlias === cleanAlias && currentPath === cleanPath) {
        if (mountedRef.current) onSwitchedRef.current?.();
        return;
      }
      switchingRef.current = true;
      setSwitching(true);
      setSwitchError(null);
      try {
        const raw = (await api.projectAddSsh(cleanAlias, cleanPath, false)) as Project;
        const project = normalizeProject({
          ...raw,
          sshAlias: raw.sshAlias || cleanAlias,
        });
        await commitSwitch(project);
      } catch (err) {
        reportFailure(err);
      } finally {
        finishSwitching();
      }
    },
    [commitSwitch, finishSwitching, reportFailure],
  );

  const closePicker = useCallback(() => setPickerAlias(null), []);

  return {
    list,
    loading,
    loadError,
    retry,
    desktop,
    switching,
    switchError,
    pickerAlias,
    chooseLocal,
    chooseSshHost,
    openRemotePath,
    closePicker,
  };
}
