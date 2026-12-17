/**
 * Pure map: App permission setting ↔ Grok CLI `--permission-mode`.
 *
 * The App exposes exactly five permissions whose persisted values are the CLI
 * names: default | auto | plan | acceptEdits | bypassPermissions.
 * `bypassPermissions` additionally passes agent `--always-approve`.
 *
 * Keep in sync with:
 * - `src-tauri/src/acp_client/spawn_flags.rs`
 * - `src-tauri/src/permission.rs`
 * - `docs/llm-wiki/catalog.md`
 */

import {
  isValidPermissionMode,
  type PermissionModeId,
} from "./grokCatalog";

/** Product permission values; each is also a CLI `--permission-mode` value. */
export const CLI_PERMISSION_MODES = [
  "default",
  "auto",
  "plan",
  "acceptEdits",
  "bypassPermissions",
] as const;

export type CliPermissionMode = PermissionModeId;

/**
 * Normalize persisted/legacy values to one of the five permission modes.
 * Legacy values from older App versions map as:
 * - ask / allow_for_session / dont_ask → default
 * - accept_edits → acceptEdits
 * - always_approve / yolo → bypassPermissions
 */
export function normalizePermissionMode(
  raw: string | null | undefined,
): PermissionModeId {
  const id = (raw ?? "").trim();
  if (!id) return "default";
  if (isValidPermissionMode(id)) return id;
  const lower = id.toLowerCase().replace(/[_\s-]/g, "");
  switch (lower) {
    case "default":
    case "ask":
    case "allowforsession":
    case "allowsession":
    case "dontask":
      return "default";
    case "acceptedits":
      return "acceptEdits";
    case "auto":
      return "auto";
    case "plan":
      return "plan";
    case "bypasspermissions":
    case "bypasspermissionsmode":
    case "alwaysapprove":
    case "always":
    case "yolo":
      return "bypassPermissions";
    default:
      return "default";
  }
}

export function isCliPermissionMode(raw: string): raw is CliPermissionMode {
  return isValidPermissionMode(raw);
}

/** Map an App permission value to CLI `--permission-mode`. */
export function policyToCliPermissionMode(
  policy: string | null | undefined,
): CliPermissionMode {
  return normalizePermissionMode(policy);
}

/** Map CLI mode / legacy value back to App permission value. */
export function cliPermissionModeToPolicy(
  mode: string | null | undefined,
): PermissionModeId {
  return normalizePermissionMode(mode);
}

/** Whether spawn should also pass agent `--always-approve`. */
export function shouldPassAlwaysApprove(mode: CliPermissionMode): boolean {
  return mode === "bypassPermissions";
}

/** Top-level CLI args for permission mode: `["--permission-mode", "<mode>"]`. */
export function permissionModeSpawnFlags(
  policy: string | null | undefined,
): [string, string] {
  return ["--permission-mode", normalizePermissionMode(policy)];
}

/** Agent-option flags that pair with the permission mode. */
export function alwaysApproveSpawnFlags(
  policy: string | null | undefined,
): string[] {
  return shouldPassAlwaysApprove(normalizePermissionMode(policy))
    ? ["--always-approve"]
    : [];
}

/** Display label for CLI mode (language-neutral token; UI localizes via i18n). */
export function cliPermissionModeLabel(mode: CliPermissionMode): string {
  return mode;
}
