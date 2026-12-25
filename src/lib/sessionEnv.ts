/**
 * Per-session agent runtime environment variables — pure model + validation.
 *
 * Values are injected into the chat's agent runtime and kept in host memory
 * only (never persisted), so the same rules apply on the client before a save
 * and on the host before apply. Keep the reserved list and limits in lockstep
 * with `src-tauri/src/session_env.rs`.
 */

export const SESSION_ENV_MAX_VARS = 64;
export const SESSION_ENV_KEY_MAX = 128;
export const SESSION_ENV_VALUE_MAX = 16 * 1024;
/**
 * Total env block cap so a save cannot exceed OS environment limits (Windows
 * CreateProcess env block is ~32 KiB). Keep in lockstep with session_env.rs.
 */
export const SESSION_ENV_TOTAL_MAX = 32 * 1024;

export type SessionEnvVar = {
  key: string;
  value: string;
};

/** Number of saved variables that would actually be injected (non-empty keys). */
export function sessionEnvCount(
  vars: readonly SessionEnvVar[] | null | undefined,
): number {
  return (Array.isArray(vars) ? vars : []).filter(
    (v) => String(v?.key ?? "").trim() !== "",
  ).length;
}

export type SessionEnvView = {
  sessionId: string;
  vars: SessionEnvVar[];
};

export type SessionEnvSetResult = {
  sessionId: string;
  vars: SessionEnvVar[];
  /** "requested" when the live agent was asked to restart; else "none". */
  agentRestart: string;
};

export type SessionEnvValidationError =
  | { reason: "too_many"; max: number }
  | { reason: "invalid_key"; key: string }
  | { reason: "duplicate_key"; key: string }
  | { reason: "reserved_key"; key: string }
  | { reason: "value_too_long"; key: string }
  | { reason: "total_too_large"; max: number }
  | { reason: "nul_value"; key: string };

export type SessionEnvValidationResult =
  | { ok: true; vars: SessionEnvVar[] }
  | { ok: false; error: SessionEnvValidationError };

/** Env names are ASCII identifiers: `[A-Za-z_][A-Za-z0-9_]*`. */
export function isValidEnvKey(raw: string): boolean {
  const key = raw.trim();
  if (!key || key.length > SESSION_ENV_KEY_MAX) return false;
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(key);
}

/**
 * App plumbing that session env must not override (case-insensitive, so
 * Windows behaves like the host check).
 */
export function isReservedEnvKey(raw: string): boolean {
  const key = raw.trim().toUpperCase();
  if (!key) return false;
  return (
    key === "GROK_HOME" ||
    key === "GROK_SESSION_ID" ||
    key === "WSLENV" ||
    key.startsWith("GROK_APP_")
  );
}

function utf8Bytes(text: string): number {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(text).length;
  }
  // Fallback when TextEncoder is unavailable (count UTF-8 bytes by hand).
  let bytes = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    bytes += cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
  }
  return bytes;
}

/**
 * Validate + normalize draft rows. Rows with an empty key are dropped so an
 * untouched "Add variable" row never blocks saving. Keys are trimmed; values
 * stay exactly as typed.
 */
export function validateSessionEnvVars(
  rows: readonly SessionEnvVar[],
): SessionEnvValidationResult {
  const vars: SessionEnvVar[] = [];
  const seen = new Set<string>();
  let totalBytes = 0;
  for (const row of rows) {
    const key = String(row?.key ?? "").trim();
    const value = String(row?.value ?? "");
    if (!key && !value) continue;
    if (!isValidEnvKey(key)) {
      return { ok: false, error: { reason: "invalid_key", key } };
    }
    if (vars.length >= SESSION_ENV_MAX_VARS) {
      return {
        ok: false,
        error: { reason: "too_many", max: SESSION_ENV_MAX_VARS },
      };
    }
    const folded = key.toUpperCase();
    if (seen.has(folded)) {
      return { ok: false, error: { reason: "duplicate_key", key } };
    }
    if (isReservedEnvKey(key)) {
      return { ok: false, error: { reason: "reserved_key", key } };
    }
    if (value.includes("\0")) {
      return { ok: false, error: { reason: "nul_value", key } };
    }
    const valueBytes = utf8Bytes(value);
    if (valueBytes > SESSION_ENV_VALUE_MAX) {
      return { ok: false, error: { reason: "value_too_long", key } };
    }
    totalBytes += utf8Bytes(key) + 1 + valueBytes + 1;
    if (totalBytes > SESSION_ENV_TOTAL_MAX) {
      return {
        ok: false,
        error: { reason: "total_too_large", max: SESSION_ENV_TOTAL_MAX },
      };
    }
    seen.add(folded);
    vars.push({ key, value });
  }
  return { ok: true, vars };
}
