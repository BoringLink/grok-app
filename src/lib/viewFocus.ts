/**
 * Which chat the workbench is showing, plus a monotonic epoch bumped on every
 * user navigation (open chat / new chat / automation takeover).
 *
 * Why the epoch: `sessionId: null` means "a draft", and **every draft looks
 * identical**. Async work started on one draft (materialize + `sessionConnect`,
 * which can take seconds) would compare `null === null`, conclude the user was
 * still on its own view, and yank the workbench back to the chat it just
 * started — right as the agent began executing. The epoch gives each draft an
 * identity so that comparison fails.
 *
 * Rule for any async path that touches view state: capture the focus **before**
 * the first `await`, and re-check it before writing.
 */
export interface ViewFocus {
  sessionId: string | null;
  epoch: number;
}

/** True when the user has not navigated since `origin` was captured. */
export function isSameView(origin: ViewFocus, current: ViewFocus): boolean {
  return origin.epoch === current.epoch;
}

/**
 * Whether async work that started on `origin` may take the workbench over for
 * `sessionId` (draft materialized into a real chat, or connect resolved).
 *
 * Allowed only when the user is already looking at that chat, or has not
 * navigated since the work started.
 */
export function shouldAdoptView(
  origin: ViewFocus,
  current: ViewFocus,
  sessionId: string,
): boolean {
  if (current.sessionId === sessionId) return true;
  return isSameView(origin, current);
}

/**
 * Whether the user is still watching the thread a send was dispatched for.
 *
 * Real ids compare directly — reopening the same chat still counts as watching
 * it. Drafts have no id, so they must also match the navigation epoch.
 */
export function isViewingSendTarget(
  origin: ViewFocus,
  current: ViewFocus,
  targetSessionId: string | null | undefined,
): boolean {
  if (targetSessionId != null) return current.sessionId === targetSessionId;
  return current.sessionId == null && isSameView(origin, current);
}

/**
 * Which App session id a composer send should bind to.
 *
 * `openSession` points `viewingSessionId` at the target **before** the shell
 * `session.sessionId` finishes swapping (journal load is async). If send used
 * only the shell id during that window, text typed in chat B was journaled
 * into the previous stuck chat A (user report with sticky thinking).
 *
 * Prefer the **viewed** id whenever it disagrees with the shell.
 */
export function resolveComposerSendSessionId(opts: {
  viewingSessionId: string | null | undefined;
  shellSessionId: string | null | undefined;
}): string | null {
  const view = opts.viewingSessionId?.trim() || null;
  const shell = opts.shellSessionId?.trim() || null;
  if (view && shell && view !== shell) return view;
  return view ?? shell;
}

/**
 * Which chat a composer send ended up targeting once it settles.
 *
 * A draft send may materialize a real session while `ensureConnected` runs;
 * the caller captured `origin.sessionId: null` and a stale shell id before
 * that. Settlement (draft restore / clear) must still name the materialized
 * session so it is not mistaken for a navigation away.
 */
export function settledSendTargetId(opts: {
  originSessionId: string | null;
  shellSessionId: string | null;
  materializedSessionId: string | null;
}): string | null {
  return (
    resolveComposerSendSessionId({
      viewingSessionId: opts.originSessionId,
      shellSessionId: opts.shellSessionId,
    }) ??
    opts.materializedSessionId ??
    null
  );
}

/**
 * Whether the user is still looking at the view a composer send started from.
 *
 * - A real session send is still here while viewing that session id.
 * - A draft send is still here while viewing the draft (same epoch), even if
 *   the send materialized a session that the view did not adopt (e.g. the
 *   newly created session was rolled back after a setup failure).
 * - A draft send that materialized and was adopted is still here while
 *   viewing the materialized session id.
 */
export function isSendOriginStillViewed(opts: {
  origin: ViewFocus;
  current: ViewFocus;
  targetSessionId: string | null;
}): boolean {
  if (
    opts.targetSessionId != null &&
    isViewingSendTarget(opts.origin, opts.current, opts.targetSessionId)
  ) {
    return true;
  }
  return (
    opts.origin.sessionId == null &&
    isViewingSendTarget(opts.origin, opts.current, null)
  );
}
