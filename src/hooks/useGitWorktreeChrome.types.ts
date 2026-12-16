import type { MutableRefObject } from "react";
import { createT } from "@/i18n";
import * as api from "@/lib/api";
import type { AppDialog } from "@/lib/app/appDialogTypes";
import type { Project, SessionRow } from "@/lib/app/sidebarModels";
import type { SettingsSectionId } from "@/lib/settingsCatalog";

type TFn = ReturnType<typeof createT>;

export type GitWorktreeGcOverlay = {
  open: boolean;
  busy: boolean;
  previewBusy: boolean;
  force: boolean;
  preview: api.GitWorktreeGcResult | null;
  error: string | null;
  close: () => void;
  submit: () => void;
  setForce: (value: boolean) => void;
};

export type GitWorktreeShipOverlay = {
  open: boolean;
  busy: boolean;
  success: { prUrl: string; prNumber: number | null } | null;
  title: string;
  body: string;
  createPr: boolean;
  draft: boolean;
  branch: string | null;
  status: string | null;
  error: string | null;
  close: () => void;
  submit: () => void;
  setTitle: (value: string) => void;
  setBody: (value: string) => void;
  setCreatePr: (value: boolean) => void;
  setDraft: (value: boolean) => void;
  openPrHub: (prNumber: number | null) => void;
};

export type GitWorktreeChromeOverlay = {
  gc: GitWorktreeGcOverlay;
  ship: GitWorktreeShipOverlay;
};

export type GitWorktreeChromeHost = {
  tr: TFn;
  activeProject: Project | null;
  projects: Project[];
  session: { sessionId: string | null };
  sessions: SessionRow[];
  showToast: (msg: string, ms?: number) => void;
  setAppDialog: (dialog: NonNullable<AppDialog>) => void;
  refreshSessions: () => void | Promise<void>;
  viewingSessionIdRef: MutableRefObject<string | null>;
  /** 草稿（尚未发送的新会话）绑定到 workspace 里的某个 worktree。 */
  setDraftWorktree: (path: string, branch: string | null | undefined) => void;
  /** 草稿回到 workspace 目录本身；带路径时只在该路径匹配时清除。 */
  clearDraftWorktree: (path?: string) => void;
  navigateSettings: (
    section?: SettingsSectionId | null,
    tab?: string | null,
  ) => void;
  setPrHubHighlightPr: (n: number | null) => void;
  setSettingsFocusAnchor: (id: string | null) => void;
};

function emptyHost(): GitWorktreeChromeHost {
  const noop = () => {};
  return {
    tr: ((k: string) => k) as TFn,
    activeProject: null,
    projects: [],
    session: { sessionId: null },
    sessions: [],
    showToast: noop,
    setAppDialog: noop,
    refreshSessions: noop,
    viewingSessionIdRef: { current: null },
    setDraftWorktree: noop,
    clearDraftWorktree: noop,
    navigateSettings: noop,
    setPrHubHighlightPr: noop,
    setSettingsFocusAnchor: noop,
  };
}

export function createGitWorktreeChromeHost(): GitWorktreeChromeHost {
  return emptyHost();
}
