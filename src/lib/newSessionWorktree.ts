/**
 * New-session worktree option (per workspace, localStorage).
 *
 * A chat only gets its own git worktree when the user turned the composer
 * option on for that workspace. The choice is remembered per project so a
 * user who always works in worktrees does not re-toggle it; it defaults to
 * off, so nothing is created behind the user's back.
 *
 * Worktrees stay background-managed: the workspace stays the single place the
 * user works in, and a draft may point at one of the workspace's existing
 * worktrees without that path ever becoming a sidebar project.
 */

import {
  ORPHAN_PROJECT_DRAFT_KEY,
  projectDraftKey,
  type ComposerProjectDraftStorage,
} from "@/lib/composerProjectDraft";

export const NEW_SESSION_WORKTREE_STORAGE_KEY = "grok.newSessionWorktree";

/** A worktree of the current workspace bound to the not-yet-sent draft. */
export type DraftWorktreeBinding = {
  path: string;
  branch: string | null;
};

export type NewSessionWorktreeOption = {
  /** User choice: provision a new worktree for the session's first message. */
  createWorktree: boolean;
  /** Existing workspace worktree the draft was pointed at, if any. */
  draftWorktree: DraftWorktreeBinding | null;
  /**
   * Session this draft already materialized on an earlier send attempt.
   *
   * A send that created a session but never got its prompt accepted (connect
   * failure, auth failure) requeues under the draft. Retrying must land on
   * that same session — and the worktree already bound to it — instead of
   * creating a second session and a second worktree.
   */
  pendingSessionId: string | null;
};

function defaultStorage(): ComposerProjectDraftStorage {
  if (typeof localStorage !== "undefined") return localStorage;
  return { getItem: () => null, setItem: () => {} };
}

/** Workspace key for the choice map (project id, or the orphan key). */
export function newSessionWorktreeKey(
  projectId: string | null | undefined,
): string {
  return projectDraftKey(projectId) || ORPHAN_PROJECT_DRAFT_KEY;
}

/** Load the whole choice map (invalid JSON → {}). */
export function loadNewSessionWorktreeChoices(
  storage: ComposerProjectDraftStorage = defaultStorage(),
): Record<string, boolean> {
  try {
    const raw = storage.getItem(NEW_SESSION_WORKTREE_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const out: Record<string, boolean> = {};
    for (const [key, value] of Object.entries(
      parsed as Record<string, unknown>,
    )) {
      const trimmed = (key || "").trim();
      if (trimmed && value === true) out[trimmed] = true;
    }
    return out;
  } catch {
    return {};
  }
}

/** True only when the user explicitly turned the option on for this workspace. */
export function isNewSessionWorktreeEnabled(
  choices: Record<string, boolean>,
  projectId: string | null | undefined,
): boolean {
  return choices[newSessionWorktreeKey(projectId)] === true;
}

/** Persist one workspace's choice (false drops the entry). */
export function saveNewSessionWorktreeChoice(
  projectId: string | null | undefined,
  enabled: boolean,
  storage: ComposerProjectDraftStorage = defaultStorage(),
): Record<string, boolean> {
  const key = newSessionWorktreeKey(projectId);
  const next = loadNewSessionWorktreeChoices(storage);
  if (enabled) next[key] = true;
  else delete next[key];
  try {
    storage.setItem(NEW_SESSION_WORKTREE_STORAGE_KEY, JSON.stringify(next));
  } catch {
    /* private mode / quota */
  }
  return next;
}

/** Normalize a path coming from a worktree row before binding a draft. */
export function normalizeDraftWorktree(
  path: string | null | undefined,
  branch: string | null | undefined,
): DraftWorktreeBinding | null {
  const trimmedPath = (path || "").trim();
  if (!trimmedPath) return null;
  const trimmedBranch = (branch || "").trim();
  return { path: trimmedPath, branch: trimmedBranch || null };
}
