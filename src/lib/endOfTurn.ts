/**
 * Unified end-of-turn reason mapping for transcript rows.
 *
 * Host journals `turn_cancelled|<reason>` (and FE may emit `turn_end|<reason>`).
 * Live rows and history reload must parse the same content so labels match.
 * Every end-of-turn reason renders as the inline TurnErrorNotice row with Retry.
 */

export type EndOfTurnReason =
  | "user_stop"
  | "agent_exit"
  | "stall"
  | "permission_denied"
  | "cli_upgrade"
  | "app_update"
  | "account_auth"
  | "provider_route"
  | "session_data_mode"
  | "host_exit"
  | "error"
  | "cancelled"
  | "unknown";

export interface EndOfTurnRowModel {
  reason: EndOfTurnReason;
  /** i18n message key under activity.* / endOfTurn.* */
  messageKey:
    | "activity.cancelledByUser"
    | "activity.cancelledAgentExit"
    | "activity.cancelled"
    | "endOfTurn.stall"
    | "endOfTurn.permissionDenied"
    | "endOfTurn.cliUpgrade"
    | "endOfTurn.appUpdate"
    | "endOfTurn.accountAuth"
    | "endOfTurn.providerRoute"
    | "endOfTurn.sessionDataMode"
    | "endOfTurn.hostExit"
    | "endOfTurn.error"
    | "endOfTurn.unknown";
}

/** Normalize host/UI reason strings into a display model. */
export function mapEndOfTurnReason(
  raw: string | null | undefined,
): EndOfTurnRowModel {
  const r = (raw || "").toLowerCase().trim();
  if (
    r === "user_stop" ||
    r === "user" ||
    r === "stop" ||
    r === "cancelled_by_user" ||
    r === "user_cancel"
  ) {
    return {
      reason: "user_stop",
      messageKey: "activity.cancelledByUser",
    };
  }
  if (r === "agent_exit" || r === "agent" || r === "process_exit") {
    return {
      reason: "agent_exit",
      messageKey: "activity.cancelledAgentExit",
    };
  }
  if (r === "stall" || r === "stream_stall" || r === "idle_timeout") {
    return {
      reason: "stall",
      messageKey: "endOfTurn.stall",
    };
  }
  if (
    r === "permission_denied" ||
    r === "permission_rejected" ||
    r === "denied" ||
    r === "permission_deny" ||
    r === "reject" ||
    r === "unknown_permission"
  ) {
    return {
      reason: "permission_denied",
      messageKey: "endOfTurn.permissionDenied",
    };
  }
  if (r === "cli_upgrade") {
    return {
      reason: "cli_upgrade",
      messageKey: "endOfTurn.cliUpgrade",
    };
  }
  if (r === "app_update") {
    return {
      reason: "app_update",
      messageKey: "endOfTurn.appUpdate",
    };
  }
  if (r === "account_auth") {
    return {
      reason: "account_auth",
      messageKey: "endOfTurn.accountAuth",
    };
  }
  if (r === "provider_route" || r === "models_aux") {
    return {
      reason: "provider_route",
      messageKey: "endOfTurn.providerRoute",
    };
  }
  if (r === "session_data_mode") {
    return {
      reason: "session_data_mode",
      messageKey: "endOfTurn.sessionDataMode",
    };
  }
  if (r === "host_exit" || r === "host" || r === "host_restart") {
    return {
      reason: "host_exit",
      messageKey: "endOfTurn.hostExit",
    };
  }
  if (r === "error" || r === "failed" || r === "turn_error") {
    return {
      reason: "error",
      messageKey: "endOfTurn.error",
    };
  }
  if (r === "cancelled" || r === "canceled" || r === "turn_cancelled") {
    return {
      reason: "cancelled",
      messageKey: "activity.cancelled",
    };
  }
  return {
    reason: "unknown",
    messageKey: "endOfTurn.unknown",
  };
}

/** End-of-turn marker names in the session journal. */
export function isEndOfTurnMarker(marker: string | null | undefined): boolean {
  const m = (marker || "").toLowerCase();
  return (
    m === "turn_cancelled" ||
    m === "turn_end" ||
    m === "stream_stall" ||
    m === "end_of_turn"
  );
}

export interface EndOfTurnRowLike {
  role?: string;
  marker?: string | null;
  content?: string | null;
  toolStatus?: string | null;
}

/** True for a transcript row that renders as an end-of-turn error row. */
export function isEndOfTurnMessageRow(
  m: EndOfTurnRowLike | null | undefined,
): boolean {
  if (!m) return false;
  if (isEndOfTurnMarker(m.marker)) return true;
  if (m.role !== "tool") return false;
  const c = (m.content || "").trim();
  return c.startsWith("turn_cancelled") || c.startsWith("turn_end|");
}

/** Reason carried by an end-of-turn marker row (null for non-marker rows). */
export function endOfTurnReasonForMessage(
  m: EndOfTurnRowLike | null | undefined,
): EndOfTurnReason | null {
  if (!isEndOfTurnMessageRow(m)) return null;
  const fromContent = parseEndOfTurnContent(m?.content);
  if (fromContent) return fromContent;
  if (m?.toolStatus) return mapEndOfTurnReason(m.toolStatus).reason;
  return "cancelled";
}

function messageLooksLikeEndOfTurn(m: {
  marker?: string | null;
  content?: string | null;
}): boolean {
  if (isEndOfTurnMarker(m.marker)) return true;
  const c = (m.content || "").trim();
  return c.startsWith("turn_end|") || c.startsWith("turn_cancelled|");
}

/**
 * True when the open turn (after the last user message) already has an
 * end-of-turn marker. Used so local Stop + Host `turn_marker` do not write
 * two user-stop rows for one interrupt.
 */
export function currentTurnHasEndMarker(
  messages: ReadonlyArray<{
    role: string;
    marker?: string | null;
    content?: string | null;
  }>,
): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role === "user") return false;
    if (messageLooksLikeEndOfTurn(m)) return true;
  }
  return false;
}

/**
 * Build content for applyTurnMarker so journal reload stays consistent.
 */
export function endOfTurnMarkerContent(reason: EndOfTurnReason): string {
  return `turn_end|${reason}`;
}

/**
 * First pipe segment after a known marker prefix.
 * Host journals `turn_cancelled|user_stop` and sometimes
 * `turn_cancelled|user_stop|partial:…` — only the reason token matters.
 */
function reasonTokenAfterPrefix(
  content: string,
  prefix: string,
): string | null {
  if (!content.startsWith(prefix)) return null;
  const rest = content.slice(prefix.length);
  if (!rest) return "";
  const token = rest.split("|")[0]?.trim() ?? "";
  return token;
}

export function parseEndOfTurnContent(
  content: string | null | undefined,
): EndOfTurnReason | null {
  if (!content) return null;
  // Live FE + journal: turn_end|<reason>
  const fromEnd = reasonTokenAfterPrefix(content, "turn_end|");
  if (fromEnd !== null) {
    return mapEndOfTurnReason(fromEnd || "unknown").reason;
  }
  // Host stop path: turn_cancelled|<reason>[|partial:…]
  // Must not collapse user_stop → generic "cancelled" (history vs live mismatch).
  const fromCancelled = reasonTokenAfterPrefix(content, "turn_cancelled|");
  if (fromCancelled !== null) {
    return mapEndOfTurnReason(fromCancelled || "cancelled").reason;
  }
  // Legacy bare marker with no reason payload.
  if (content === "turn_cancelled" || content.startsWith("turn_cancelled")) {
    return "cancelled";
  }
  return null;
}

export interface RetryableErrorRowLike extends EndOfTurnRowLike {
  id: string;
  isError?: boolean;
  streaming?: boolean;
}

/**
 * Id of the row that owns the current turn's error-row Retry action.
 * The last settled assistant row owns Retry when it is an error row; an
 * end-of-turn marker owns it when no assistant row follows.
 * A normal answer after the marker (or an old turn) yields null.
 */
export function latestRetryableErrorRowId(
  messages: ReadonlyArray<RetryableErrorRowLike>,
): string | null {
  let lastUser = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") {
      lastUser = i;
      break;
    }
  }
  for (let i = messages.length - 1; i > lastUser; i--) {
    const m = messages[i]!;
    if (m.role === "assistant" && !m.streaming) {
      return m.isError ? m.id : null;
    }
    if (isEndOfTurnMessageRow(m)) return m.id;
  }
  return null;
}
