/**
 * Process-only Plan tab body — renders plan mode's `plan.md` from its real
 * path (polled through the host), PlanReviewPanel when a review is live, and
 * contextual empty states (parity with ResourceViewer plan empty) otherwise.
 */

import { useMemo, type ReactNode } from "react";
import { createT, type Locale } from "@/i18n";
import { MarkdownBody } from "@/components/MarkdownBody";
import { OverlayScroll } from "@/components/OverlayScroll";
import { PlanReviewPanel } from "@/components/PlanReviewPanel";
import { PlanFileHeader } from "@/components/side-workbench/PlanFileHeader";
import { usePlanFile } from "@/hooks/usePlanFile";
import type { PlanReviewState } from "@/lib/planBody";
import { resolvePlanFileView } from "@/lib/planFile";
import { hasReviewablePlan, resolvePlanResourceEmptyState } from "@/lib/planModePro";

export type PlanTabChrome = {
  /** Composer access mode (`plan` | `agent` | …). */
  composerMode?: string;
  /** Settings: allow plan mode (false → spawn --no-plan). Default true. */
  planEnabled?: boolean;
  /** User hard-dismissed this plan cycle. */
  userClosed?: boolean;
  /** Local plan history archive is non-empty. */
  hasHistory?: boolean;
};

export type PlanTabProps = {
  locale: Locale | string;
  /** App session whose plan file the panel renders. */
  sessionId?: string | null;
  plan?: PlanReviewState | null;
  planFocusKey?: number | null;
  /** PLAN-MODE-PRO empty-state context. */
  planChrome?: PlanTabChrome | null;
  onApprovePlan?: () => void;
  onRequestPlanChanges?: (note?: string) => void;
  onDismissPlan?: () => void;
  /** Open local plan history archive. */
  onOpenPlanHistory?: () => void;
};

export function PlanTab({
  locale,
  sessionId = null,
  plan = null,
  planFocusKey = null,
  planChrome = null,
  onApprovePlan,
  onRequestPlanChanges,
  onDismissPlan,
  onOpenPlanHistory,
}: PlanTabProps) {
  const tr = useMemo(() => createT(locale as Locale), [locale]);
  // Steps alone are the thread's step card; here they get the empty state,
  // not a review header for a plan that does not exist.
  const hasPlan = hasReviewablePlan(plan);

  const planResourceEmpty = useMemo(
    () =>
      resolvePlanResourceEmptyState({
        planVisible: hasPlan,
        planEnabled: planChrome?.planEnabled !== false,
        userClosed: !!planChrome?.userClosed,
        composerMode: planChrome?.composerMode ?? "agent",
        hasHistory: !!planChrome?.hasHistory,
      }),
    [
      hasPlan,
      planChrome?.planEnabled,
      planChrome?.userClosed,
      planChrome?.composerMode,
      planChrome?.hasHistory,
    ],
  );

  const planFile = usePlanFile(sessionId);
  const fileView = resolvePlanFileView({
    file: planFile.file,
    fileBody: planFile.fileBody,
    memoryBody: plan?.body,
    sawFile: planFile.sawFile,
  });
  const filePath = planFile.file?.path ?? null;
  const fileReadable = planFile.file?.status === "ok";
  const showHeader =
    !!filePath && (fileView.source !== "none" || fileView.reason !== "noPlan");

  const header: ReactNode = showHeader ? (
    <PlanFileHeader
      path={filePath!}
      displayPath={planFile.file?.displayPath}
      canReveal={fileReadable || planFile.file?.status === "unreadable"}
      tr={tr}
    />
  ) : null;
  const memoryNote: ReactNode =
    planFile.file && fileView.source === "memory" ? (
      <div className="sw-plan__note" role="status" data-testid="plan-file-memory-note">
        {tr("plan.file.memoryFallback")}
      </div>
    ) : null;

  if (!hasPlan && fileView.source !== "none" && planFile.file) {
    return (
      <div className="sw-plan" data-testid="side-plan-tab">
        {header}
        {memoryNote}
        <OverlayScroll className="plan-review__scroll">
          <div
            className="plan-review__body sw-plan__doc"
            data-testid="plan-file-body"
            data-source={fileView.source}
          >
            <div className="plan-review__md">
              <MarkdownBody locale={locale as Locale}>{fileView.markdown}</MarkdownBody>
            </div>
          </div>
        </OverlayScroll>
      </div>
    );
  }

  if (!hasPlan && fileView.source === "none" && fileView.reason !== "noPlan") {
    const missing = fileView.reason === "missing";
    return (
      <div className="sw-plan" data-testid="side-plan-tab">
        {header}
        <div
          className="rp__empty-state plan-resource-empty"
          data-testid="plan-resource-empty"
          data-empty-kind={missing ? "file_missing" : "file_unreadable"}
          role="status"
        >
          <div className="rp__empty-title plan-resource-empty__title">
            {tr(missing ? "plan.file.missingTitle" : "plan.file.unreadableTitle")}
          </div>
          <div className="rp__empty-desc plan-resource-empty__hint">
            {tr(missing ? "plan.file.missingHint" : "plan.file.unreadableHint")}
          </div>
          {!missing && planFile.file?.error ? (
            <div className="rp__empty-desc plan-resource-empty__hint sw-plan__error-detail">
              {planFile.file.error}
            </div>
          ) : null}
        </div>
      </div>
    );
  }

  if (!hasPlan || !plan) {
    return (
      <div className="sw-plan" data-testid="side-plan-tab">
        <div
          className={
            "rp__empty-state plan-resource-empty plan-resource-empty--" +
            (planResourceEmpty?.kind ?? "idle")
          }
          data-testid="plan-resource-empty"
          data-empty-kind={planResourceEmpty?.kind ?? "idle"}
          role="status"
        >
          <div className="rp__empty-title plan-resource-empty__title">
            {tr(planResourceEmpty?.titleKey ?? "resources.plan")}
          </div>
          <div className="rp__empty-desc plan-resource-empty__hint">
            {tr(planResourceEmpty?.hintKey ?? "resources.planEmpty")}
          </div>
          {(planResourceEmpty?.showHistoryCta ?? false) && onOpenPlanHistory ? (
            <button
              type="button"
              className="btn btn--ghost btn--sm plan-resource-empty__cta"
              onClick={onOpenPlanHistory}
              data-testid="plan-resource-empty-history"
            >
              {tr("plan.history")}
            </button>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <div className="sw-plan" data-testid="side-plan-tab">
      {header}
      {memoryNote}
      <PlanReviewPanel
        plan={fileView.source === "file" ? { ...plan, body: fileView.markdown } : plan}
        forceExpandKey={planFocusKey}
        labels={{
          ready: tr("plan.ready"),
          waiting: tr("plan.waiting"),
          progress: tr("planBar.progress"),
          done: tr("planBar.done"),
          empty: tr("plan.empty"),
          approve: tr("plan.approve"),
          changes: tr("plan.changes"),
          dismiss: tr("plan.dismiss"),
          steps: tr("plan.steps"),
          fraction: tr("planBar.fraction"),
          expandDetails: tr("plan.expandDetails"),
          collapseDetails: tr("plan.collapseDetails"),
          current: tr("planBar.current"),
          edit: tr("plan.edit"),
          cancelEdit: tr("plan.cancelEdit"),
          requestWithDraft: tr("plan.requestWithDraft"),
          approveDirtyHint: tr("plan.approveDirtyHint"),
          draftPlaceholder: tr("plan.draftPlaceholder"),
          draftAria: tr("plan.draftAria"),
          discardTitle: tr("plan.discardTitle"),
          discardMessage: tr("plan.discardMessage"),
          discardConfirm: tr("plan.discardConfirm"),
          discardCancel: tr("common.cancel"),
          draftEmpty: tr("plan.draftEmpty"),
          draftTooLong: tr("plan.draftTooLong"),
          close: tr("common.close"),
        }}
        onApprove={onApprovePlan}
        onRequestChanges={onRequestPlanChanges}
        onDismiss={onDismissPlan}
      />
    </div>
  );
}
