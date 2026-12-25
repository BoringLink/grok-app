/** Shared props/types for the environment panel blocks. */

export type EnvInfoJump =
  | { type: "review" }
  | { type: "local" }
  | { type: "branch"; branch?: string }
  | { type: "push" };

/** Optional session/workspace line stats passed from the workbench. */
export type EnvChangeSummary = {
  add: number;
  del: number;
  /** Distinct files when line stats are unavailable. */
  fileCount?: number;
};

export type GitEnvSnapshot = {
  branch: string | null;
  dirtyCount: number;
  isGit: boolean;
  loading: boolean;
};
