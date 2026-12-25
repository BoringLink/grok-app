/**
 * Loads SSH hosts (`ssh_list_hosts`) while the Env panel is open and switches
 * the workspace between this computer and an SSH host folder.
 *
 * Existing chats move through `session_move_to_project` (the same Host write
 * path as *Move chat*): untrusted targets and cwd changes confirm via the in-app
 * dialog before the agent process is dropped and reopened in the new folder.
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

  const commitSwitch = useCallback(
    async (project: Project) => {
      const b = bridgeRef.current;
      if (!b) return;
      await b.refreshProjects();
      const sid = (b.sessionId || "").trim();
      const row = sid ? b.sessions.find((s) => s.id === sid) : undefined;

      // Draft chat (no persisted session row): bind its workspace directly.
      if (!row) {
        setSwitching(true);
        try {
          b.setActiveProject(project);
          b.setExpandedProjects((prev) => ({ ...prev, [project.id]: true }));
          if (mountedRef.current) onSwitchedRef.current?.();
        } finally {
          if (mountedRef.current) setSwitching(false);
        }
        return;
      }

      const targetPid = normalizeProjectId(project.id);
      if (normalizeProjectId(row.projectId) === targetPid) {
        b.setActiveProject(project);
        return;
      }

      const executeMove = async (trustedTarget: Project) => {
        setSwitching(true);
        setSwitchError(null);
        try {
          await api.sessionMoveToProject(row.id, targetPid);
          const cur = bridgeRef.current;
          if (!cur) return;
          cur.setSessions((list) =>
            list.map((s) =>
              s.id === row.id ? applySessionMoveMeta(s, targetPid) : s,
            ),
          );
          cur.setActiveProject(trustedTarget);
          cur.setExpandedProjects((prev) => ({
            ...prev,
            [trustedTarget.id]: true,
          }));
          cur.resetLiveAfterMove(row.id);
          await cur.refreshSessions();
          await cur.refreshProjects();
          cur.showToast(
            tr("session.move.ok", {
              name: (row.title || tr("session.untitled")).trim(),
              project: projectDisplayName(trustedTarget, tr),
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
                  name: projectDisplayName(trustedTarget, tr),
                });
          if (mountedRef.current) setSwitchError(message);
          b.showToast(message, 4500);
        } finally {
          if (mountedRef.current) setSwitching(false);
        }
      };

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
              const trusted = (await api.projectTrust(project.id)) as Project;
              await executeMove({ ...project, ...trusted, trusted: true });
            } catch (err) {
              const message = formatError(err);
              if (mountedRef.current) setSwitchError(message);
              b.showToast(message, 4500);
            }
          },
        });
        return;
      }

      b.setAppDialog({
        kind: "confirm",
        title: tr("session.move.title"),
        message: tr("session.move.confirm", {
          name: (row.title || tr("session.untitled")).trim(),
          project: projectDisplayName(project, tr),
        }),
        confirmLabel: tr("session.move.action"),
        onConfirm: () => {
          void executeMove(project);
        },
      });
    },
    [formatError, tr],
  );

  const chooseLocal = useCallback(async () => {
    const b = bridgeRef.current;
    if (!b || switching) return;
    const activeSsh = (b.activeProject?.sshAlias || "").trim();
    if (!activeSsh) return;
    if (!api.isDesktopHost()) {
      setSwitchError(tr("side.env.computerHostOnly"));
      return;
    }
    setSwitching(true);
    setSwitchError(null);
    try {
      const path = await api.pickDirectory();
      if (!path) return;
      const project = normalizeProject((await api.projectAdd(path, false)) as Project);
      await commitSwitch(project);
    } catch (err) {
      const message = formatError(err);
      if (mountedRef.current) setSwitchError(message);
      b.showToast(message, 4500);
    } finally {
      if (mountedRef.current) setSwitching(false);
    }
  }, [commitSwitch, formatError, switching, tr]);

  const chooseSshHost = useCallback(
    (alias: string) => {
      if (switching) return;
      const clean = alias.trim();
      if (!clean) return;
      setSwitchError(null);
      setPickerAlias(clean);
    },
    [switching],
  );

  const openRemotePath = useCallback(
    async (path: string) => {
      const b = bridgeRef.current;
      const alias = (pickerAlias || "").trim();
      if (!b || !alias) return;
      setPickerAlias(null);
      const cleanPath = path.trim();
      const currentPath = (b.activeProject?.path || "").trim();
      if (b.activeProject?.sshAlias === alias && currentPath === cleanPath) {
        return;
      }
      setSwitching(true);
      setSwitchError(null);
      try {
        const raw = (await api.projectAddSsh(alias, cleanPath, false)) as Project;
        const project = normalizeProject({
          ...raw,
          sshAlias: raw.sshAlias || alias,
        });
        await commitSwitch(project);
      } catch (err) {
        const message = formatError(err);
        if (mountedRef.current) setSwitchError(message);
        b.showToast(message, 4500);
      } finally {
        if (mountedRef.current) setSwitching(false);
      }
    },
    [commitSwitch, formatError, pickerAlias],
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
