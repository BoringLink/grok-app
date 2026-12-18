import { REMOTE_CHANNEL_IDS, type ChannelInstance, type ChannelStatusTone, type RemoteChannelId } from "./types";
import {
  feishuHealthHintKeys,
  validateFeishuConfig,
} from "./feishuConfig";

/** Health tone for badges / callouts (maps to RimBadge). */
export type RimChannelHealthTone = "ok" | "warn" | "err" | "neutral";

/** Connection transport family for human-readable health. */
export type RimChannelTransport = "websocket" | "unknown";

export type RimChannelHealthDetail = {
  channel: RemoteChannelId;
  /** Sidebar / header status light */
  tone: ChannelStatusTone;
  /** Badge tone for RimBadge */
  badgeTone: RimChannelHealthTone;
  /** i18n key for primary status label */
  statusKey: string;
  /** Transport family */
  transport: RimChannelTransport;
  /** i18n key for transport line */
  transportKey: string;
  /** Human options summary (non-secret), e.g. domain=feishu */
  modeLabel: string | null;
  /** True when credentials are present (masked) */
  hasCredentials: boolean;
  /** True when instance enabled */
  enabled: boolean;
  /** Bridge reports this instance as connected */
  bridgeLinked: boolean;
  /** ACL allow_from is open (*) — warn when enabled */
  openAcl: boolean;
  /** Credential completeness for channel-specific required secret keys */
  credentialsReady: boolean;
  /** Missing bind keys (option keys, never secret values) */
  missingKeys: string[];
  /** Sanitized last error (redacted) */
  lastError: string | null;
  /** Short guidance keys (i18n) for UI bullets */
  hintKeys: string[];
};

export type ClassifyChannelHealthInput = {
  instance: ChannelInstance;
  /** Bridge is running or listening */
  bridgeRunning: boolean;
  /** Instance id appears in bridge.connectedChannels */
  bridgeLinked?: boolean;
  /**
   * Optional: which secret field keys are filled in the form right now.
   * Used only for incomplete-form hints — never stores values.
   */
  secretKeysFilled?: ReadonlySet<string>;
  /**
   * Draft options from the open form (domain, app_id…).
   * Merged over instance.options for readiness / transport — never secrets.
   */
  draftOptions?: Record<string, unknown>;
  /** Draft Feishu/Lark app_id for format check only (never stored). */
  appIdValue?: string | null;
};

/** Host ids are strings; anything outside Feishu/Lark degrades to a plain badge. */
function isFeishuLike(channel: string): boolean {
  return (REMOTE_CHANNEL_IDS as readonly string[]).includes(channel);
}

function maskSecretValue(raw: string): string {
  if (raw.length <= 8) return "••••";
  return `${raw.slice(0, 3)}…${raw.slice(-2)}`;
}

function toneToBadge(tone: ChannelStatusTone): RimChannelHealthTone {
  switch (tone) {
    case "connected":
      return "ok";
    case "configured":
      return "warn";
    case "error":
      return "err";
    default:
      return "neutral";
  }
}

function statusKeyFor(tone: ChannelStatusTone): string {
  return `settings.remoteIm.status.${tone}`;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Redact secret-looking substrings from error text. */
export function sanitizeChannelError(raw: unknown): string | null {
  if (raw == null) return null;
  let s = String(raw).replace(/[\u0000-\u001f]/g, "").trim();
  if (!s) return null;
  // token=... / secret=... pairs
  s = s.replace(
    /\b([A-Za-z0-9_]*(?:secret|token|password|key)[A-Za-z0-9_]*)\s*[:=]\s*([^\s,;]+)/gi,
    (_, k: string) => `${k}=••••`,
  );
  s = s.replace(
    /\b((?:sk|xai|xoxb|xapp|ghp|gho)-[A-Za-z0-9._-]{6,})\b/gi,
    (m) => maskSecretValue(m),
  );
  s = s.replace(/https?:\/\/[^\s]+/gi, "[url]");
  if (s.length > 240) s = s.slice(0, 237) + "…";
  return s;
}

export function transportForChannel(channel: string): RimChannelTransport {
  return isFeishuLike(channel) ? "websocket" : "unknown";
}

/** Non-secret mode summary for the health card. */
export function channelModeLabel(
  channel: string,
  options: Record<string, unknown>,
): string | null {
  if (!isFeishuLike(channel)) return null;
  const domain = String(options.domain ?? "feishu");
  if (domain === "lark") return "domain=lark";
  if (domain === "custom") return "domain=custom";
  return "domain=feishu";
}

/**
 * Check required bind fields + optional in-form secret keys.
 * Does not read secret values — only presence of keys in secretKeysFilled
 * or hasCredentials flag.
 */
export function credentialReadiness(
  channel: string,
  instance: ChannelInstance,
  secretKeysFilled?: ReadonlySet<string>,
  /** Optional Feishu/Lark app_id for format checks (never stored). */
  appIdValue?: string | null,
): { ready: boolean; missingKeys: string[] } {
  if (!isFeishuLike(channel)) return { ready: false, missingKeys: [] };
  const opts = isRecord(instance.options) ? instance.options : {};
  const v = validateFeishuConfig({
    options: opts,
    secretKeysFilled,
    hasCredentials: instance.hasCredentials,
    appIdValue,
    channel: channel as RemoteChannelId,
  });
  return { ready: v.ok, missingKeys: [...v.missing] };
}

export function classifyChannelHealth(
  input: ClassifyChannelHealthInput,
): RimChannelHealthDetail {
  const { instance, bridgeRunning } = input;
  const channel = instance.channel;
  const savedOpts = isRecord(instance.options) ? instance.options : {};
  const opts = {
    ...savedOpts,
    ...(isRecord(input.draftOptions) ? input.draftOptions : {}),
  };
  // Readiness evaluates against draft-merged options for honest mode switches.
  const readinessInstance: ChannelInstance = {
    ...instance,
    options: opts,
  };
  const bridgeLinked = !!input.bridgeLinked;
  const openAcl =
    !instance.acl?.allowFrom ||
    String(instance.acl.allowFrom).trim() === "" ||
    String(instance.acl.allowFrom).trim() === "*";

  const { ready: credentialsReady, missingKeys } = credentialReadiness(
    channel,
    readinessInstance,
    input.secretKeysFilled,
    input.appIdValue,
  );

  // Honest status: never "connected" without vault + complete bind + Bridge link.
  // Incomplete drafts (bad shapes, missing keys) stay at most "configured" —
  // soft-fail, never a live claim.
  const credsUsable = !!instance.hasCredentials && credentialsReady;

  let tone: ChannelStatusTone = "unconfigured";
  if (instance.lastError) {
    tone = "error";
  } else if (
    credsUsable &&
    instance.enabled &&
    bridgeRunning &&
    bridgeLinked
  ) {
    tone = "connected";
  } else if (credsUsable && instance.enabled && bridgeRunning) {
    // Enabled + bridge up but not yet linked — "configured" until linked
    tone = "configured";
  } else if (credsUsable) {
    tone = "configured";
  } else if (instance.hasCredentials && !credentialsReady) {
    // Saved vault but current draft incomplete
    tone = "configured";
  }

  const transport = transportForChannel(channel);
  const hintKeys: string[] = [];

  if (!instance.hasCredentials && !credentialsReady) {
    hintKeys.push("settings.remoteIm.health.hint.needCredentials");
  } else if (!instance.enabled) {
    hintKeys.push("settings.remoteIm.health.hint.disabled");
  } else if (!bridgeRunning) {
    hintKeys.push("settings.remoteIm.health.hint.bridgeStopped");
  } else if (!bridgeLinked && instance.enabled && credentialsReady) {
    hintKeys.push("settings.remoteIm.health.hint.notLinked");
  }

  if (openAcl && instance.hasCredentials) {
    hintKeys.push("settings.remoteIm.health.hint.openAcl");
  }

  if (isFeishuLike(channel)) {
    const feishuV = validateFeishuConfig({
      options: opts,
      secretKeysFilled: input.secretKeysFilled,
      hasCredentials: instance.hasCredentials,
      appIdValue: input.appIdValue,
      channel: channel as RemoteChannelId,
    });
    const enableFeishuCard =
      opts.enable_feishu_card === undefined
        ? true
        : opts.enable_feishu_card === true || opts.enable_feishu_card === "true";
    for (const k of feishuHealthHintKeys(feishuV, {
      openAcl: openAcl && instance.hasCredentials,
      enableFeishuCard,
    })) {
      hintKeys.push(k);
    }
  }

  // Dedup preserve order
  const seen = new Set<string>();
  const uniqueHints = hintKeys.filter((k) => {
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });

  return {
    channel,
    tone,
    badgeTone: toneToBadge(tone),
    statusKey: statusKeyFor(tone),
    transport,
    transportKey: "settings.remoteIm.conn.websocket",
    modeLabel: channelModeLabel(channel, opts),
    hasCredentials: !!instance.hasCredentials,
    enabled: !!instance.enabled,
    bridgeLinked,
    openAcl,
    credentialsReady,
    missingKeys,
    lastError: sanitizeChannelError(instance.lastError),
    hintKeys: uniqueHints.slice(0, 7),
  };
}

/** True when this channel gets the deeper health card (not just badge). */
export function channelHasDeepHealth(channel: string): boolean {
  return isFeishuLike(channel);
}
