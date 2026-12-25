/**
 * Unified end-of-turn reason mapping for transcript chips.
 *
 * Host journals `turn_cancelled|<reason>` (and FE may emit `turn_end|<reason>`).
 * Live chips and history reload must parse the same content so labels match.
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

const ERROR_END_REASONS: ReadonlySet<EndOfTurnReason> = new Set<EndOfTurnReason>([
  "host_exit",
  "agent_exit",
  "error",
  "permission_denied",
]);

/**
 * Errors and breakdowns render as the inline error row (with Retry), never as
 * an end-of-turn hint chip.
 */
export function isErrorEndOfTurnReason(reason: EndOfTurnReason): boolean {
  return ERROR_END_REASONS.has(reason);
}

/** Only user Stop keeps the inline Continue action on the hint chip. */
export function endOfTurnChipShowsContinue(reason: EndOfTurnReason): boolean {
  return reason === "user_stop";
}

export interface EndOfTurnChipModel {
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
  tone: "neutral" | "warning" | "error";
}

/** Normalize host/UI reason strings into a chip model. */
export function mapEndOfTurnReason(
  raw: string | null | undefined,
): EndOfTurnChipModel {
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
      tone: "neutral",
    };
  }
  if (r === "agent_exit" || r === "agent" || r === "process_exit") {
    return {
      reason: "agent_exit",
      messageKey: "activity.cancelledAgentExit",
      tone: "warning",
    };
  }
  if (r === "stall" || r === "stream_stall" || r === "idle_timeout") {
    return {
      reason: "stall",
      messageKey: "endOfTurn.stall",
      tone: "warning",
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
      tone: "error",
    };
  }
  if (r === "cli_upgrade") {
    return {
      reason: "cli_upgrade",
      messageKey: "endOfTurn.cliUpgrade",
      tone: "warning",
    };
  }
  if (r === "app_update") {
    return {
      reason: "app_update",
      messageKey: "endOfTurn.appUpdate",
      tone: "warning",
    };
  }
  if (r === "account_auth") {
    return {
      reason: "account_auth",
      messageKey: "endOfTurn.accountAuth",
      tone: "warning",
    };
  }
  if (r === "provider_route" || r === "models_aux") {
    return {
      reason: "provider_route",
      messageKey: "endOfTurn.providerRoute",
      tone: "warning",
    };
  }
  if (r === "session_data_mode") {
    return {
      reason: "session_data_mode",
      messageKey: "endOfTurn.sessionDataMode",
      tone: "warning",
    };
  }
  if (r === "host_exit" || r === "host" || r === "host_restart") {
    return {
      reason: "host_exit",
      messageKey: "endOfTurn.hostExit",
      tone: "warning",
    };
  }
  if (r === "error" || r === "failed" || r === "turn_error") {
    return {
      reason: "error",
      messageKey: "endOfTurn.error",
      tone: "error",
    };
  }
  if (r === "cancelled" || r === "canceled" || r === "turn_cancelled") {
    return {
      reason: "cancelled",
      messageKey: "activity.cancelled",
      tone: "neutral",
    };
  }
  return {
    reason: "unknown",
    messageKey: "endOfTurn.unknown",
    tone: "neutral",
  };
}

/** Markers that should render as EndOfTurnChip family. */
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

/** True for a transcript row that renders as an end-of-turn marker. */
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

/** True when an end-of-turn marker row must render as the inline error row. */
export function isErrorEndOfTurnMessageRow(
  m: EndOfTurnRowLike | null | undefined,
): boolean {
  const reason = endOfTurnReasonForMessage(m);
  return reason !== null && isErrorEndOfTurnReason(reason);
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
 * end-of-turn chip. Used so local Stop + Host `turn_marker` do not paint
 * two "Stopped by user" rows for one interrupt.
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
 * error/breakdown end-of-turn marker owns it when no assistant row follows.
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
    if (isErrorEndOfTurnMessageRow(m)) return m.id;
  }
  return null;
}
