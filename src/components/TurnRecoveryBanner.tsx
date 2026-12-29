/**
 * In-progress host recovery. Distinct from the terminal error banner:
 * the turn is still being retried, so the user should wait or Stop.
 */

import type { createT } from "@/i18n";

export function TurnRecoveryBanner({
  tr,
  onStop,
}: {
  tr: ReturnType<typeof createT>;
  onStop: () => void;
}) {
  return (
    <div
      className="stall-banner recovery-banner"
      role="status"
      aria-live="polite"
      data-testid="turn-recovery"
    >
      <span className="recovery-banner__spinner" aria-hidden />
      <div className="recovery-banner__copy">
        <div className="recovery-banner__title">{tr("error.recovering.title")}</div>
        <div className="recovery-banner__body">{tr("error.recovering.body")}</div>
      </div>
      <button
        type="button"
        className="btn btn--ghost recovery-banner__stop"
        onClick={onStop}
      >
        {tr("error.recovering.stop")}
      </button>
    </div>
  );
}
