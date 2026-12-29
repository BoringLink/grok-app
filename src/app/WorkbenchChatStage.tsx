/**
 * Chat stage: secondary-live banner, stall/plan/find chrome, error
 * banner, a11y live region, and ConversationThreadLive. Composer is passed
 * as children so it stays inside main__stage.
 */
import type { CSSProperties, Dispatch, ReactNode, SetStateAction } from "react";
import * as api from "@/lib/api";
import { createT, resolveLocale } from "@/i18n";
import type { StreamStallView } from "@/lib/streamStallView";
import { StreamStallBanner } from "@/components/StreamStallBanner";
import { sessionGoalClear } from "@/lib/goalClear";
import { goalOrchPhaseLabelKey, type GoalOrchEvent } from "@/lib/goalOrch";
import { AttachedChatLookupContext, type AttachedChatLookup } from "@/components/AttachedChatLookup";
import type { ResourceOpenTarget } from "@/components/resource-viewer/types";
import type { MessageTimeFormat } from "@/lib/messageTimeFormatPref";
import type { SessionPlanState } from "@/lib/planSession";
import type { GoalOrchSessionIndicator } from "@/lib/goalOrchView";
import type { StopLatchState } from "@/lib/stopLatch";
import type { UiBusyGate } from "@/lib/sessionPhase";
import type { SessionLiveMap } from "@/lib/sessionLiveStore";
import { sessionTranscriptStore as sessionTranscriptStoreInstance } from "@/lib/sessionTranscriptStore";
import type { ErrorBannerView } from "@/lib/session/errors";
import type { ErrorDeckAction } from "@/lib/errorDeck";
import type { Attachment } from "@/lib/attachments";
import type { SessionFileChange } from "@/lib/sessionChanges";
import type { Project } from "@/lib/app/sidebarModels";
import type { ChatMessage, SessionSnapshot } from "@/lib/session";
import { UiErrorBoundary } from "@/components/UiErrorBoundary";
import { ConversationThreadLive } from "@/components/lobe-chat";
import { GoalOrchSessionChip } from "@/components/GoalOrchSessionChip";
import { PlanStatusBar } from "@/components/PlanStatusBar";
import { ChatFindLive } from "@/components/ChatFindLive";
import { TurnRecoveryBanner } from "@/components/TurnRecoveryBanner";
import { isHostTurnRecovering } from "@/lib/turnRecoveryUi";

type TFn = ReturnType<typeof createT>;
type TStore = typeof sessionTranscriptStoreInstance;

export type WorkbenchChatStageProps = {
  children: ReactNode;
  activeProject: Project | null;
  approvePlan: () => Promise<void>;
  attachLabels: {
    open: string;
    reveal: string;
    copyPath: string;
    copyImage: string;
    addToComposer: string;
    remove: string;
    viewImage: string;
    previewBroken: string;
    previewMissing: string;
    previewPending: string;
  };
  attachedChatLookup: AttachedChatLookup;
  beginEditLastUser: (msg: ChatMessage) => void;
  canEditLastUser: boolean;
  canRewindSession: boolean;
  cancelEditUser: () => void;
  chatFindFocusKey: number;
  composerFloatPad: number;
  connecting: boolean;
  copyGoalOrchControlSummary: () => Promise<void>;
  dismissPlan: () => void;
  editAttachments: Attachment[];
  editSubmitting: boolean;
  editingUserMessageId: string | null;
  effectiveProjectPath: string | null;
  errorBanner: ErrorBannerView | null;
  errorDetailOpen: boolean;
  exitPlanMode: () => void;
  goalMode: boolean;
  goalOrchSessionChip: GoalOrchSessionIndicator | null;
  goalOrchSessionEvents: GoalOrchEvent[];
  hasChatTurnError: boolean;
  isSecondaryWindow: boolean;
  journalPending: boolean;
  lastUserMessageId: string | null;
  liveMap: SessionLiveMap;
  locale: string;
  mainPane: "chat" | "automations" | "kanban";
  messageTimeFormat: MessageTimeFormat;
  mode: string;
  onForkFromAssistantMessage: (msg: ChatMessage) => void;
  onRewindToUserMessage: (msg: ChatMessage) => void;
  onThreadAddAttachmentToComposer: (att: Attachment) => void;
  onThreadAddQuote: (quote: {
    text: string;
    comment: string;
    sourceMessageId?: string;
  }) => void;
  endAndContinueBusy: boolean;
  onStallEndAndContinue: (sessionId: string) => void;
  onThreadOpenError: (message: string) => void;
  onThreadOpenModifiedPath: (path: string) => void;
  onThreadOpenResource: (target: ResourceOpenTarget) => void;
  onThreadOpenSessionChanges: () => void;
  onThreadRemoveEditAttachment: (att: Attachment) => void;
  openExternalLinkFromChat: (url: string) => void;
  openPlanInResource: () => void;
  openReliability: () => void;
  openRequestPlanChanges: () => void;
  plan: SessionPlanState;
  regenerateLastAssistant: (message: ChatMessage) => Promise<void>;
  retryTurnError: (message: ChatMessage) => Promise<void>;
  requestClearLocalGoalOrchTimeline: () => void;
  retryAgentConnect: () => void;
  runErrorBannerAction: (action: ErrorDeckAction) => void;
  session: SessionSnapshot;
  sessionChanges: SessionFileChange[];
  sessionJsonSchema: string | null;
  sessionTranscriptStore: TStore;
  setErrorDetailOpen: Dispatch<SetStateAction<boolean>>;
  setGoalMode: Dispatch<SetStateAction<boolean>>;
  setShowChatFind: Dispatch<SetStateAction<boolean>>;
  setStreamStall: Dispatch<SetStateAction<StreamStallView>>;
  shouldDisableReconnectBecauseConnecting: (connecting: boolean) => boolean;
  showChatFind: boolean;
  showMessageTimestamps: boolean;
  showToast: (msg: string, ms?: number) => void;
  stop: (sessionId?: string | null) => Promise<boolean>;
  stopGate: UiBusyGate;
  stopLatch: StopLatchState;
  streamA11yNote: string;
  streamStall: StreamStallView;
  structuredOutputLabels: {
    title: string;
    badge: string;
    copy: string;
    copied: string;
    export: string;
    invalidJson: string;
    empty: string;
    valid: string;
    schemaMismatch: string;
    missingRequired: string;
    streaming?: string;
    partial?: string;
    partialKeys?: string;
    timeline?: string;
    usage?: string;
    usageIo?: string;
    usageTotal?: string;
  };
  structuredOutputUsage: {
    inputTokens: number | null;
    outputTokens: number | null;
    totalTokens: number | null;
  } | null;
  submitEditLastUser: (msg: ChatMessage, storedDisplay: string) => Promise<void>;
  tr: TFn;
  turnStartedAt: number | null;
  welcomeSession: boolean;
};
export function WorkbenchChatStage(p: WorkbenchChatStageProps) {
  const {
    activeProject, approvePlan, attachLabels, attachedChatLookup, beginEditLastUser,
    canEditLastUser, canRewindSession, cancelEditUser, chatFindFocusKey, composerFloatPad, connecting,
    copyGoalOrchControlSummary, dismissPlan, editAttachments, editSubmitting, editingUserMessageId, effectiveProjectPath,
    errorBanner, errorDetailOpen, exitPlanMode, goalMode, goalOrchSessionChip,
    goalOrchSessionEvents, hasChatTurnError, isSecondaryWindow, journalPending, lastUserMessageId, liveMap,
    locale, mainPane, messageTimeFormat, mode,
    onForkFromAssistantMessage, onRewindToUserMessage, onThreadAddAttachmentToComposer, onThreadAddQuote, endAndContinueBusy, onStallEndAndContinue, onThreadOpenError,
    onThreadOpenModifiedPath, onThreadOpenResource, onThreadOpenSessionChanges, onThreadRemoveEditAttachment, openExternalLinkFromChat, openPlanInResource,
    openReliability, openRequestPlanChanges, plan, regenerateLastAssistant, retryTurnError,
    requestClearLocalGoalOrchTimeline, retryAgentConnect, runErrorBannerAction, session, sessionChanges, sessionJsonSchema, sessionTranscriptStore,
    setErrorDetailOpen, setGoalMode, setShowChatFind,
    setStreamStall, shouldDisableReconnectBecauseConnecting, showChatFind, showMessageTimestamps,
    showToast, stop, stopGate, stopLatch, streamA11yNote,
    streamStall, structuredOutputLabels, structuredOutputUsage, submitEditLastUser,
    tr, turnStartedAt, welcomeSession,
    children,
  } = p;
  const recovering = isHostTurnRecovering(session);
  return (
    <>
          {/* Secondary multi-window: concurrent live tip + focus main. */}
          {isSecondaryWindow && mainPane === "chat" && (
            <div
              className="view-only-banner"
              role="status"
              aria-label={tr("session.secondaryLiveTitle")}
            >
              <div className="view-only-banner__row">
                <div className="view-only-banner__copy">
                  <div className="view-only-banner__title">
                    {tr("session.secondaryLiveTitle")}
                  </div>
                  <div className="view-only-banner__body">
                    {tr("session.secondaryLiveBanner")}
                  </div>
                </div>
                {api.isDesktopHost() ? (
                  <button
                    type="button"
                    className="btn btn--ghost view-only-banner__action"
                    onClick={() => {
                      void api.focusMainWindow().catch((e) => {
                        showToast(
                          tr("session.focusMainWindowFailed") +
                            ": " +
                            String(e),
                          3200,
                        );
                      });
                    }}
                  >
                    {tr("session.focusMainWindow")}
                  </button>
                ) : null}
              </div>
            </div>
          )}

          {streamStall && mainPane === "chat" ? (
            <StreamStallBanner
              stall={streamStall}
              sessionId={session.sessionId}
              live={liveMap[streamStall.sessionId || session.sessionId || ""]}
              tr={tr}
              busy={endAndContinueBusy}
              onKeepWaiting={() => setStreamStall(null)}
              onEndTurn={() => {
                setStreamStall(null);
                void stop();
              }}
              onEndAndContinue={onStallEndAndContinue}
            />
          ) : null}

          {mainPane === "chat" && (!plan.barDismissed || goalMode) && (
            <PlanStatusBar
              goalMode={goalMode}
              mode={mode}
              planVisible={plan.visible}
              planWaiting={plan.waiting}
              planRpcId={plan.rpcId}
              planNeedsResume={
                plan.visible &&
                plan.rpcId == null &&
                (plan.gateStale || plan.awaitingAgentApproval)
              }
              hasBody={!!plan.body.trim()}
              entries={plan.entries}
              labels={{
                goal: tr("planBar.goal"),
                planMode: tr("planBar.planMode"),
                progress: tr("planBar.progress"),
                review: tr("planBar.review"),
                done: tr("planBar.done"),
                resume: tr("planBar.resume"),
                approve: tr("plan.approve"),
                changes: tr("plan.changes"),
                dismiss: tr("plan.dismiss"),
                exitPlanMode: tr("plan.exitPlanMode"),
                expand: tr("planBar.expand"),
                clearGoal: tr("planBar.clearGoal"),
                aria: tr("planBar.aria"),
              }}
              onApprove={() => void approvePlan()}
              onRequestChanges={() => openRequestPlanChanges()}
              onDismiss={() => void dismissPlan()}
              onExitPlanMode={exitPlanMode}
              onClearGoal={() => {
                setGoalMode(false);
                sessionGoalClear.arm(session.sessionId, session.state);
              }}
              onOpenDetails={() => openPlanInResource()}
            />
          )}

          {mainPane === "chat" && goalOrchSessionChip ? (
            <GoalOrchSessionChip
              indicator={goalOrchSessionChip}
              phaseLabel={tr(
                goalOrchPhaseLabelKey(goalOrchSessionChip.phase),
              )}
              canClear={goalOrchSessionEvents.length > 0}
              labels={{
                chipLabel:
                  goalOrchSessionChip.kind === "waiting"
                    ? tr("reliability.goal.sessionChipWaiting")
                    : tr("reliability.goal.sessionChip", {
                        phase: tr(
                          goalOrchPhaseLabelKey(goalOrchSessionChip.phase),
                        ),
                      }),
                aria:
                  goalOrchSessionChip.kind === "waiting"
                    ? tr("reliability.goal.sessionChipWaitingAria")
                    : tr("reliability.goal.sessionChipAria", {
                        phase: tr(
                          goalOrchPhaseLabelKey(goalOrchSessionChip.phase),
                        ),
                      }),
                title:
                  goalOrchSessionChip.kind === "waiting"
                    ? tr("reliability.goal.sessionChipWaitingTitle")
                    : tr(goalOrchPhaseLabelKey(goalOrchSessionChip.phase)),
                menuAria: tr("reliability.goal.sessionMenuAria"),
                openReliability: tr("reliability.goal.openReliability"),
                copySummary: tr("reliability.goal.copySummary"),
                clearTimeline: tr("reliability.goal.clearTimeline"),
              }}
              onOpenReliability={() => openReliability()}
              onCopySummary={() => void copyGoalOrchControlSummary()}
              onClearTimeline={requestClearLocalGoalOrchTimeline}
            />
          ) : null}

          {mainPane === "chat" && showChatFind && (
            <ChatFindLive
              focusNonce={chatFindFocusKey}
              labels={{
                placeholder: tr("chatFind.placeholder"),
                prev: tr("chatFind.prev"),
                next: tr("chatFind.next"),
                close: tr("chatFind.close"),
                count: tr("chatFind.count"),
                noMatches: tr("chatFind.noMatches"),
                aria: tr("chatFind.aria"),
              }}
              onClose={() => setShowChatFind(false)}
            />
          )}
          {recovering && mainPane === "chat" ? (
            <TurnRecoveryBanner
              tr={tr}
              onStop={() => {
                void stop(session.sessionId);
              }}
            />
          ) : null}
          {/* Pre-turn / host errors: T04 deck (problem · cause · primary · secondary) */}
          {errorBanner && !hasChatTurnError && !recovering && (
            <div className="error-banner" role="alert">
              {errorBanner.code ? (
                <div className="error-banner__code">{errorBanner.code}</div>
              ) : null}
              <div className="error-banner__summary">{errorBanner.summary}</div>
              {errorBanner.cause ? (
                <div className="error-banner__cause">{errorBanner.cause}</div>
              ) : null}
              <div className="error-banner__actions">
                {errorBanner.primary ? (
                  <button
                    type="button"
                    className="btn btn--primary error-banner__primary"
                    disabled={
                      shouldDisableReconnectBecauseConnecting(connecting) &&
                      errorBanner.primary.id === "reconnect"
                    }
                    onClick={() => {
                      if (errorBanner.primary) {
                        runErrorBannerAction(errorBanner.primary);
                      }
                    }}
                  >
                    {errorBanner.primary.label}
                  </button>
                ) : null}
                {errorBanner.secondary ? (
                  <button
                    type="button"
                    className="btn btn--ghost error-banner__secondary"
                    disabled={
                      shouldDisableReconnectBecauseConnecting(connecting) &&
                      errorBanner.secondary.id === "reconnect"
                    }
                    onClick={() => {
                      if (errorBanner.secondary) {
                        runErrorBannerAction(errorBanner.secondary);
                      }
                    }}
                  >
                    {errorBanner.secondary.label}
                  </button>
                ) : null}
                {!errorBanner.primary &&
                  (errorBanner.reconnectHint ||
                    session.state === "disconnected") && (
                    <button
                      type="button"
                      className="btn btn--ghost error-banner__reconnect"
                      disabled={shouldDisableReconnectBecauseConnecting(
                        connecting,
                      )}
                      onClick={() => {
                        setErrorDetailOpen(false);
                        retryAgentConnect();
                      }}
                    >
                      {tr("main.reconnect")}
                    </button>
                  )}
                {errorBanner.detail ? (
                  <button
                    type="button"
                    className="error-banner__details-btn"
                    aria-expanded={errorDetailOpen}
                    onClick={() => setErrorDetailOpen((v: boolean) => !v)}
                  >
                    {errorDetailOpen
                      ? tr("error.hideDetails")
                      : tr("error.details")}
                  </button>
                ) : null}
              </div>
              {errorBanner.detail && errorDetailOpen && (
                <pre className="error-banner__detail">{errorBanner.detail}</pre>
              )}
            </div>
          )}

          <div
            className="main__stage"
            style={
              {
                ["--composer-float-pad"]: `${composerFloatPad}px`,
              } as CSSProperties
            }
          >
          <div className="sr-only" aria-live="polite" aria-atomic="true">
            {streamA11yNote}
          </div>
          <AttachedChatLookupContext.Provider value={attachedChatLookup}>
          <UiErrorBoundary
            resetKey={session.sessionId ?? `draft-${session.title ?? "new"}`}
            labels={{
              title: tr("ui.errorBoundary.title"),
              body: tr("ui.errorBoundary.body"),
              retry: tr("ui.errorBoundary.retry"),
            }}
          >
          <ConversationThreadLive
            onAddQuote={onThreadAddQuote}
            locale={resolveLocale(locale)}
            sessionState={
              stopLatch.phase === "force_idle" || stopGate.forceIdle
                ? "ready"
                : session.state
            }
            sessionKey={session.sessionId ?? `draft-${session.title ?? "new"}`}
            projectPath={effectiveProjectPath}
            sshAlias={activeProject?.sshAlias ?? null}
            suppressEmptyCopy={welcomeSession}
            journalLoading={journalPending}
            hasExistingSession={!!session.sessionId}
            journalHydrated={
              !!session.sessionId &&
              sessionTranscriptStore.isJournalHydrated(session.sessionId)
            }
            canEditLastUser={canEditLastUser}
            lastUserMessageId={lastUserMessageId}
            editingUserMessageId={editingUserMessageId}
            editSubmitting={editSubmitting}
            editAttachments={editAttachments}
            onEditUserMessage={beginEditLastUser}
            onCancelEditUserMessage={cancelEditUser}
            onSubmitEditUserMessage={submitEditLastUser}
            onRemoveEditAttachment={onThreadRemoveEditAttachment}
            canRegenerate={canEditLastUser && !editSubmitting}
            onRegenerateAssistant={regenerateLastAssistant}
            onRetryTurnError={retryTurnError}
            canRewindSession={canRewindSession && !!session.sessionId}
            onRewindToUserMessage={onRewindToUserMessage}
            onForkFromAssistantMessage={onForkFromAssistantMessage}
            turnStartedAt={turnStartedAt}
            onOpenSessionChanges={onThreadOpenSessionChanges}
            onOpenModifiedPath={onThreadOpenModifiedPath}
            sessionChanges={sessionChanges}
            onOpenResource={onThreadOpenResource}
            onOpenError={onThreadOpenError}
            onOpenExternalLink={openExternalLinkFromChat}
            onAddAttachmentToComposer={onThreadAddAttachmentToComposer}
            attachLabels={attachLabels}
            showTimestamps={showMessageTimestamps}
            messageTimeFormat={messageTimeFormat}
            structuredOutputActive={!!sessionJsonSchema}
            structuredOutputSchema={sessionJsonSchema}
            structuredOutputUsage={structuredOutputUsage}
            structuredOutputLabels={structuredOutputLabels}
            stepEntries={plan.entries}
            stepsClosed={plan.userClosed}
          />
          </UiErrorBoundary>
          </AttachedChatLookupContext.Provider>
          {children}
          </div>
    </>
  );
}
