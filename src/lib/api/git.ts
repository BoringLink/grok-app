/** API domain: git */

import {
  invoke,
} from "./host";

/** One linked git worktree from `git worktree list --porcelain`. */
export interface GitWorktreeEntry {
  path: string;
  head?: string | null;
  branch?: string | null;
  detached: boolean;
  isMain: boolean;
  locked: boolean;
  prunable: boolean;
}

export interface GitWorktreesResult {
  available: boolean;
  worktrees: GitWorktreeEntry[];
  reason?: string | null;
  /** Absolute `~/.grok` for CLI-aligned worktree placement / badge detection. */
  cliGrokHome?: string | null;
}

/** List worktrees for a project folder. Soft-fails when git/repo missing. */
export async function gitWorktreesList(projectPath: string) {
  return invoke<GitWorktreesResult>("git_worktrees_list", { projectPath });
}

export type {
  GitBranchEntry,
  GitBranchesResult,
  GitSwitchBranchResult,
  GitSwitchKind,
} from "../gitBranches";

/** List local + remote-only branches. Soft-fails when git/repo missing. */
export async function gitBranchesList(projectPath: string) {
  return invoke<import("../gitBranches").GitBranchesResult>("git_branches_list", {
    projectPath,
  });
}

/**
 * In-place `git switch` in the project worktree.
 * `startPoint` set → create a local tracking branch from that remote ref.
 */
export async function gitSwitchBranch(
  projectPath: string,
  branch: string,
  startPoint?: string | null,
) {
  return invoke<import("../gitBranches").GitSwitchBranchResult>(
    "git_switch_branch",
    {
      projectPath,
      branch,
      startPoint: startPoint?.trim() || null,
    },
  );
}

// ── GitHub PR hub (`gh pr list|view|checks`) ────────────────────────────────

export type {
  GitPrHubEntry,
  GitPrHubListResult,
  GitPrHubViewResult,
  GitPrCheckEntry,
  GitPrChecksResult,
  GitPrCommentEntry,
  GitPrCommentsResult,
  PrChecksSummary,
  PrChecksOverall,
} from "../gitPrHub";

/** List PRs for a project folder via `gh pr list --json`. Soft-fails when gh/git missing. */
export async function gitPrList(
  projectPath: string,
  opts?: { limit?: number | null; state?: string | null },
) {
  return invoke<import("../gitPrHub").GitPrHubListResult>("git_pr_list", {
    projectPath,
    limit: opts?.limit ?? null,
    state: opts?.state?.trim() || null,
  });
}

/** View one PR via `gh pr view <n> --json`. Soft-fails when gh/git missing. */
export async function gitPrView(projectPath: string, number: number) {
  return invoke<import("../gitPrHub").GitPrHubViewResult>("git_pr_view", {
    projectPath,
    number,
  });
}

/** List CI checks for a PR via `gh pr checks <n> --json`. Soft-fails when gh/git missing. */
export async function gitPrChecks(projectPath: string, number: number) {
  return invoke<import("../gitPrHub").GitPrChecksResult>("git_pr_checks", {
    projectPath,
    number,
  });
}

/**
 * Recent conversation comments + reviews for a PR via
 * `gh pr view <n> --json comments,reviews,url,number`. Soft-fails when gh/git missing.
 */
export async function gitPrComments(projectPath: string, number: number) {
  return invoke<import("../gitPrHub").GitPrCommentsResult>("git_pr_comments", {
    projectPath,
    number,
  });
}

/** One CLI-tracked worktree from `grok worktree list` (JSON or text). */
export interface CliWorktreeEntry {
  id: string;
  name: string;
  path: string;
  branch?: string | null;
  status?: string | null;
  kind?: string | null;
  repoName?: string | null;
  sourceRepo?: string | null;
  /** True when path exists as a directory (safe to open as cwd). */
  pathOk?: boolean;
  head?: string | null;
}

export interface CliWorktreesResult {
  available: boolean;
  worktrees: CliWorktreeEntry[];
  reason?: string | null;
  cliFound: boolean;
  /** `json` | `text` | `none` */
  source?: string | null;
}

/**
 * List Grok Build CLI-tracked worktrees (`grok worktree list --json`).
 * Soft-fails when CLI is missing or the command is unsupported.
 */
export async function cliWorktreesList(opts?: {
  all?: boolean | null;
  repo?: string | null;
}) {
  return invoke<CliWorktreesResult>("cli_worktrees_list", {
    all: opts?.all ?? null,
    repo: opts?.repo?.trim() || null,
  });
}

/** Parsed fields from `grok worktree db stats` (text or JSON). */
export interface CliWorktreeDbStats {
  total?: number | null;
  alive?: number | null;
  dead?: number | null;
  dbSize?: string | null;
  dbSizeBytes?: number | null;
}

export interface CliWorktreeDbPathResult {
  available: boolean;
  path?: string | null;
  pathOk?: boolean;
  reason?: string | null;
  cliFound: boolean;
  unsupported?: boolean;
}

export interface CliWorktreeDbStatsResult {
  available: boolean;
  stats?: CliWorktreeDbStats | null;
  summary?: string | null;
  raw?: string | null;
  reason?: string | null;
  cliFound: boolean;
  unsupported?: boolean;
  /** `json` | `text` | `none` */
  source?: string | null;
}

export interface CliWorktreeDbRebuildResult {
  ok: boolean;
  available: boolean;
  message?: string | null;
  discovered?: number | null;
  registered?: number | null;
  alreadyTracked?: number | null;
  reason?: string | null;
  cliFound: boolean;
  unsupported?: boolean;
}

/**
 * CLI worktree DB path (`grok worktree db path`, Grok Build 0.2.117+).
 * Soft-fails when CLI is missing or too old.
 */
export async function cliWorktreeDbPath() {
  return invoke<CliWorktreeDbPathResult>("cli_worktree_db_path");
}

/**
 * CLI worktree DB stats (`grok worktree db stats`, Grok Build 0.2.117+).
 * Soft-fails when CLI is missing or too old.
 */
export async function cliWorktreeDbStats() {
  return invoke<CliWorktreeDbStatsResult>("cli_worktree_db_stats");
}

/**
 * Rebuild CLI worktree DB from a filesystem scan
 * (`grok worktree db rebuild`, Grok Build 0.2.117+). Soft-fails on old CLIs.
 */
export async function cliWorktreeDbRebuild() {
  return invoke<CliWorktreeDbRebuildResult>("cli_worktree_db_rebuild");
}

/** Result of creating a linked worktree (`git worktree add` / `grok worktree create`). */
export interface GitWorktreeAddResult {
  path: string;
  name: string;
  startPoint?: string | null;
  /**
   * 创建阶段不检出分支，因此这里为 null；分支在会话被命名时由宿主检出。
   */
  branch?: string | null;
}

/** App 登记库（`{app_data}/worktrees.json`）里的一条 worktree 记录。 */
export interface AppWorktreeRow {
  id: string;
  path: string;
  mainPath: string;
  name: string;
  branch?: string | null;
  /** `shared`（CLI 登记）| `independent`（agent-home，App 登记）。 */
  mode: string;
  createdAt: string;
}

/** 登记记录 + 磁盘现状。 */
export interface AppWorktreeEntry extends AppWorktreeRow {
  /** `ok` | `missing` | `unregistered`. */
  status: string;
}

export interface AppWorktreeListResult {
  dbPath: string;
  worktrees: AppWorktreeEntry[];
}

export interface AppWorktreeRebuildResult {
  removed: number;
  remaining: number;
}

/** 列出 App 创建并登记的 worktree（含 agent-home 模式）。 */
export async function appWorktreesList() {
  return invoke<AppWorktreeListResult>("app_worktrees_list");
}

/** 清理登记库：丢弃目录已不存在或已不是注册 worktree 的记录（不动磁盘）。 */
export async function appWorktreesRebuild() {
  return invoke<AppWorktreeRebuildResult>("app_worktrees_rebuild");
}

/** Where new worktrees go, derived by the host from `session_data_mode`. */
export interface GitWorktreeCreateMode {
  /** `shared` | `independent`. */
  mode: string;
  /** `cli` | `sibling`. */
  layout: "cli" | "sibling";
  /** Shared mode creates through Grok Build CLI and needs the binary. */
  cliFound: boolean;
}

/** Resolve the create mode (shared → CLI-managed, independent → sibling). */
export async function gitWorktreeCreateMode() {
  return invoke<GitWorktreeCreateMode>("git_worktree_create_mode");
}

/**
 * Create a linked worktree for a project folder and return its path.
 *
 * The location is decided by the host from `session_data_mode`:
 * shared → `grok worktree create` (CLI-managed), independent → sibling of the
 * main checkout. See docs/llm-wiki/git-worktrees.md.
 * Throws when not a git repo / git or CLI missing / path exists / invalid name.
 */
export async function gitWorktreeAdd(
  projectPath: string,
  name: string,
  startPoint?: string | null,
) {
  return invoke<GitWorktreeAddResult>("git_worktree_add", {
    projectPath,
    name,
    startPoint: startPoint?.trim() || null,
  });
}

/** Native folder dialog → add project. Returns null if user cancels. */
export type GitWorktreeGcResult = {
  dryRun?: boolean;
  force?: boolean;
  pruned?: number;
  /** Alias used by some UI call sites. */
  prunedCount?: number;
  /** Preview list of prunable worktree paths (when dry-run). */
  prunable?: any;
  stdout?: string;
  stderr?: string;
  output?: string;
};

export async function gitWorktreeGc(
  projectPathOrOpts:
    | string
    | {
        projectPath: string;
        dryRun?: boolean;
        force?: boolean;
        expire?: string | null;
      },
  forceArg?: boolean,
  dryRunArg?: boolean,
): Promise<GitWorktreeGcResult> {
  const opts =
    typeof projectPathOrOpts === "string"
      ? {
          projectPath: projectPathOrOpts,
          force: forceArg ?? false,
          dryRun: dryRunArg ?? false,
          expire: null as string | null,
        }
      : projectPathOrOpts;
  return invoke<GitWorktreeGcResult>("git_worktree_gc", {
    projectPath: opts.projectPath,
    dryRun: opts.dryRun ?? false,
    force: opts.force ?? false,
    expire: opts.expire ?? null,
  });
}

export type GitWorktreeRemoveResult = {
  path: string;
  force: boolean;
};

export async function gitWorktreeRemove(opts: {
  projectPath: string;
  worktreePath: string;
  force?: boolean;
}): Promise<GitWorktreeRemoveResult> {
  return invoke<GitWorktreeRemoveResult>("git_worktree_remove", {
    projectPath: opts.projectPath,
    worktreePath: opts.worktreePath,
    force: opts.force ?? false,
  });
}

/** One row from host `git_worktree_compare` (`git diff --name-status`). */
export type GitWorktreeCompareEntry = {
  status: string;
  path: string;
  oldPath?: string | null;
};

/**
 * Soft-fail compare of two worktree paths / refs.
 * `available: false` with `reason` when same path, missing, not git, etc.
 */
export type GitWorktreeCompareResult = {
  available: boolean;
  entries: GitWorktreeCompareEntry[];
  /** Raw name-status stdout for client re-parse. */
  raw?: string | null;
  reason?: string | null;
  base: string;
  other: string;
  baseRef?: string | null;
  otherRef?: string | null;
  /** True when host truncated entries (cap honesty). */
  truncated?: boolean;
  total?: number;
};

/**
 * Compare two worktree paths via `git diff --name-status <base>...<other>`.
 * Soft-fails when paths missing / not git / different repos.
 * Does not merge or apply.
 */
export async function gitWorktreeCompare(opts: {
  basePath: string;
  otherPath: string;
  baseBranch?: string | null;
  otherBranch?: string | null;
}): Promise<GitWorktreeCompareResult> {
  return invoke<GitWorktreeCompareResult>("git_worktree_compare", {
    basePath: opts.basePath,
    otherPath: opts.otherPath,
    baseBranch: opts.baseBranch?.trim() || null,
    otherBranch: opts.otherBranch?.trim() || null,
  });
}

/** Soft-fail result of `git push -u origin HEAD` (worktree ship flow). */
export type GitPushBranchResult = {
  available: boolean;
  ok: boolean;
  branch?: string | null;
  remote?: string | null;
  stdout?: string | null;
  stderr?: string | null;
  reason?: string | null;
};

/**
 * Push the current HEAD branch to origin for a project path.
 * Soft-fails when git / origin / non-repo are missing (`available: false`).
 */
export async function gitPushBranch(
  projectPath: string,
): Promise<GitPushBranchResult> {
  return invoke<GitPushBranchResult>("git_push_branch", { projectPath });
}

/** Soft-fail result of `gh pr create` (worktree ship flow). */
export type GhPrCreateResult = {
  available: boolean;
  ok: boolean;
  url?: string | null;
  repo?: string | null;
  base?: string | null;
  head?: string | null;
  stdout?: string | null;
  stderr?: string | null;
  reason?: string | null;
};

/**
 * Create a GitHub PR via `gh pr create` (argv only). Soft-fails without `gh`.
 * Never reports success without a PR URL.
 */
export async function ghPrCreate(opts: {
  projectPath: string;
  title: string;
  body?: string | null;
  draft?: boolean;
  base?: string | null;
  head?: string | null;
  repo?: string | null;
}): Promise<GhPrCreateResult> {
  return invoke<GhPrCreateResult>("gh_pr_create", {
    projectPath: opts.projectPath,
    title: opts.title,
    body: opts.body ?? null,
    draft: opts.draft ?? false,
    base: opts.base ?? null,
    head: opts.head ?? null,
    repo: opts.repo ?? null,
  });
}

/** Persist last active chat without full settings_set side-effects. */
