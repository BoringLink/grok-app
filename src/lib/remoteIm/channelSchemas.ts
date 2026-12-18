/**
 * Schema-driven Remote IM channel catalog helpers.
 * Field lists and CHANNEL_SCHEMAS live in channelSchemaCatalog.ts.
 */

import { REMOTE_CHANNEL_IDS, type ChannelInstance, type ChannelSchema, type RemoteChannelId } from "./types";
import { CHANNEL_SCHEMAS } from "./channelSchemaCatalog";
export { CHANNEL_SCHEMAS };

/** Channel ids the Settings sidebar must list (mirrors Host `CATALOG_CHANNELS`). */
export const REQUIRED_CHANNEL_IDS: RemoteChannelId[] = [...REMOTE_CHANNEL_IDS];

export function getChannelSchema(
  id: RemoteChannelId | string,
): ChannelSchema | undefined {
  return CHANNEL_SCHEMAS.find((c) => c.id === id);
}

export function isRemoteChannelId(v: string): v is RemoteChannelId {
  return CHANNEL_SCHEMAS.some((c) => c.id === v);
}

/** Drops instances whose channel this build no longer ships (old local caches / hosts). */
export function knownChannelInstances(list: unknown): ChannelInstance[] {
  if (!Array.isArray(list)) return [];
  return list.filter(
    (i): i is ChannelInstance =>
      !!i &&
      typeof i === "object" &&
      typeof (i as { channel?: unknown }).channel === "string" &&
      isRemoteChannelId((i as { channel: string }).channel),
  );
}

/** Default non-secret options from schema */
export function defaultOptionsFor(schema: ChannelSchema): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of schema.fields) {
    if (f.secret) continue;
    if (f.defaultValue !== undefined) out[f.key] = f.defaultValue;
  }
  return out;
}

/** Visible fields given current option values */
export function visibleFields(
  schema: ChannelSchema,
  values: Record<string, unknown>,
  section?: ChannelSchema["fields"][0]["section"],
) {
  return schema.fields.filter((f) => {
    if (section && f.section !== section) return false;
    if (!f.when) return true;
    return values[f.when.key] === f.when.equals;
  });
}

/** Primary bind fields only (required credentials for connect). */
export function primaryBindFields(
  schema: ChannelSchema,
  values: Record<string, unknown>,
) {
  return visibleFields(schema, values, "bind").filter((f) => f.required || f.section === "bind");
}

/** Everything else goes under Advanced collapse. */
export function advancedPanelFields(
  schema: ChannelSchema,
  values: Record<string, unknown>,
) {
  const bindExtra = visibleFields(schema, values, "bind").filter(
    (f) => !f.required,
  );
  return [
    ...bindExtra,
    ...visibleFields(schema, values, "options"),
    ...visibleFields(schema, values, "advanced"),
  ];
}

/** Validate required bind fields (non-secret may be empty if hasCredentials) */
export function validateBindFields(
  schema: ChannelSchema,
  values: Record<string, unknown>,
  opts?: {
    hasCredentials?: boolean;
    secretKeysFilled?: Set<string>;
    /**
     * Last-saved options. When a secret field becomes visible only after a
     * conditional field changes, vault reuse is denied
     * until the new secret keys are filled (honest soft-fail).
     */
    savedValues?: Record<string, unknown>;
  },
): { ok: boolean; missing: string[] } {
  const missing: string[] = [];
  for (const f of visibleFields(schema, values, "bind")) {
    if (!f.required) continue;
    const v = values[f.key];
    const empty =
      v === undefined ||
      v === null ||
      (typeof v === "string" && v.trim() === "");
    if (empty) {
      if (f.secret && opts?.secretKeysFilled?.has(f.key)) continue;
      if (
        f.secret &&
        opts?.hasCredentials &&
        !opts.secretKeysFilled?.has(f.key)
      ) {
        // Reuse vault only if this secret was already required under saved values
        if (opts.savedValues) {
          const wasVisible =
            !f.when || opts.savedValues[f.when.key] === f.when.equals;
          if (wasVisible) continue;
          // Mode switch → require re-entry
        } else {
          // Legacy callers without savedValues keep previous soft reuse
          continue;
        }
      }
      missing.push(f.key);
    }
  }
  return { ok: missing.length === 0, missing };
}

/** Parse `cli_xxx:secret` style paste into app_id + app_secret */
export function parseIdSecretPair(
  raw: string,
): { app_id: string; app_secret: string } | null {
  const s = raw.trim();
  const idx = s.indexOf(":");
  if (idx <= 0 || idx === s.length - 1) return null;
  const app_id = s.slice(0, idx).trim();
  const app_secret = s.slice(idx + 1).trim();
  if (!app_id || !app_secret) return null;
  return { app_id, app_secret };
}
