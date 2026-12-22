/**
 * One task's detail view inside the Tasks side tab: fields, assignee / claim,
 * parent, blockers, children and history. Pickers open through the tab's
 * shared ContextMenu (`onMenu`), so this view owns no overlay of its own.
 */

import { useEffect, useMemo, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { intlLocale, type Locale, type MessageKey } from "@/i18n";
import {
  IconArrowLeft,
  IconChat,
  IconClose,
  IconGitBranch,
  IconHistory,
  IconPlus,
} from "@/components/icons";
import {
  describeTaskHistory,
  shortSessionId,
  taskActorLabel,
  taskAssigneeLabel,
  canOpenFix,
  taskChildren,
  taskStatusLabelKey,
  type ProjectTask,
  type TaskEdgeContract,
  visibleTaskHistory,
  type TaskHistoryEntry,
  type TaskSoftClaim,
} from "@/lib/projectTasks";
import { TaskLandBadges } from "./TaskLandBadges";

export type TaskDetailMenu = "status" | "parent" | "blocker" | "assign";

export type TaskDetailProps = {
  locale: Locale | string;
  tr: (key: MessageKey, vars?: Record<string, string>) => string;
  task: ProjectTask;
  tasks: readonly ProjectTask[];
  statusIcon: (status: ProjectTask["status"]) => ReactNode;
  onBack: () => void;
  onOpenTask: (id: string) => void;
  onMenu: (kind: TaskDetailMenu, e: ReactMouseEvent<HTMLElement>) => void;
  onAssign: (assignee: ProjectTask["assignee"]) => void;
  onRelease: () => void;
  /** Ready, unclaimed (or stale-claimed) and not a human's task. */
  canStartSession: boolean;
  startingSession: boolean;
  onStartSession: () => void;
  /** Display name of the claiming session, when the task is claimed. */
  claimSessionName: string | null;
  onOpenSession: (sessionId: string) => void;
  onRemoveBlocker: (blockerId: string) => void;
  /** Blank clears. Resolves false when the write failed (the tab shows why). */
  onSetContract: (blockerId: string, contract: string | null) => Promise<boolean>;
  onClearParent: () => void;
  /** Opens a fix task for this done task (BOR-246); `fixing` while it is in flight. */
  onOpenFix: () => void;
  fixing: boolean;
  loadHistory: (taskId: string) => Promise<TaskHistoryEntry[]>;
  /** Live soft claims of the task's session; resolves empty on failure. */
  loadSoftClaims: (taskId: string) => Promise<TaskSoftClaim[]>;
};

/** Soft claims are announced by messages, not task writes, so they are polled. */
const SOFT_CLAIMS_POLL_MS = 30_000;

type HistoryState =
  | { kind: "loading" }
  | { kind: "error" }
  | { kind: "ready"; taskId: string; entries: TaskHistoryEntry[] };

function TaskLink({
  task,
  statusIcon,
  onOpen,
  trailing,
  below,
}: {
  task: ProjectTask;
  statusIcon: TaskDetailProps["statusIcon"];
  onOpen: () => void;
  trailing?: ReactNode;
  /** Rendered under the link row, inside the same list item. */
  below?: ReactNode;
}) {
  const row = (
    <>
      <button type="button" className="sw-tasks__link-main" onClick={onOpen}>
        <span className={`sw-tasks__status sw-tasks__status--${task.status}`}>
          {statusIcon(task.status)}
        </span>
        <span className="sw-tasks__key">{task.key}</span>
        <span className="sw-tasks__title">{task.title}</span>
      </button>
      {trailing}
    </>
  );
  if (!below) return <li className="sw-tasks__link">{row}</li>;
  return (
    <li className="sw-tasks__edge">
      <div className="sw-tasks__link">{row}</div>
      {below}
    </li>
  );
}

type ContractEdit = { blockerId: string; value: string; saving: boolean };

function EdgeContractRow({
  tr,
  blocker,
  contract,
  edit,
  formatTime,
  onEdit,
  onChange,
  onSave,
  onCancel,
}: {
  tr: TaskDetailProps["tr"];
  blocker: ProjectTask;
  contract: TaskEdgeContract | undefined;
  edit: ContractEdit | null;
  formatTime: (at: string) => string;
  onEdit: () => void;
  onChange: (value: string) => void;
  onSave: () => void;
  onCancel: () => void;
}) {
  if (edit) {
    return (
      <div className="sw-tasks__contract sw-tasks__field-row" data-testid="tasks-contract-editor">
        <input
          className="sw-tasks__rename"
          type="text"
          autoFocus
          value={edit.value}
          disabled={edit.saving}
          placeholder={tr("projectTasks.detail.contractPlaceholder", { key: blocker.key })}
          aria-label={tr("projectTasks.detail.contractAria", { key: blocker.key })}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              onSave();
            } else if (e.key === "Escape") {
              e.preventDefault();
              onCancel();
            }
          }}
        />
        <button type="button" className="sw-tasks__text-btn" disabled={edit.saving} onClick={onSave}>
          {tr("common.save")}
        </button>
        <button type="button" className="sw-tasks__text-btn" disabled={edit.saving} onClick={onCancel}>
          {tr("common.cancel")}
        </button>
      </div>
    );
  }
  if (!contract) {
    return (
      <div className="sw-tasks__contract">
        <button type="button" className="sw-tasks__text-btn" onClick={onEdit}>
          {tr("projectTasks.detail.contractAdd")}
        </button>
      </div>
    );
  }
  return (
    <div className="sw-tasks__contract" data-testid="tasks-contract">
      <span className="sw-tasks__contract-text">{contract.contract}</span>
      {contract.changedAt ? (
        <span
          className="sw-tasks__badge sw-tasks__badge--flag"
          title={tr("projectTasks.detail.contractChangedHint", {
            key: blocker.key,
            time: formatTime(contract.changedAt),
          })}
        >
          {tr("projectTasks.detail.contractChanged")}
        </span>
      ) : null}
      <button type="button" className="sw-tasks__text-btn" onClick={onEdit}>
        {tr("projectTasks.detail.contractEdit")}
      </button>
    </div>
  );
}

export function TaskDetail({
  locale,
  tr,
  task,
  tasks,
  statusIcon,
  onBack,
  onOpenTask,
  onMenu,
  onAssign,
  onRelease,
  canStartSession,
  startingSession,
  onStartSession,
  claimSessionName,
  onOpenSession,
  onRemoveBlocker,
  onSetContract,
  onClearParent,
  onOpenFix,
  fixing,
  loadHistory,
  loadSoftClaims,
}: TaskDetailProps) {
  const [history, setHistory] = useState<HistoryState>({ kind: "loading" });
  const [softClaims, setSoftClaims] = useState<{ taskId: string; claims: TaskSoftClaim[] } | null>(
    null,
  );
  const [contractEdit, setContractEdit] = useState<ContractEdit | null>(null);
  useEffect(() => setContractEdit(null), [task.id]);
  const byId = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks]);
  const parent = task.parentId ? byId.get(task.parentId) ?? null : null;
  const blockers = task.blockedBy
    .map((id) => byId.get(id))
    .filter((t): t is ProjectTask => !!t);
  const children = taskChildren(task, tasks);
  const fixesTask = task.fixes ? tasks.find((t) => t.id === task.fixes) ?? null : null;
  const fixedBy = tasks.filter((t) => t.fixes === task.id);
  const timeFormat = useMemo(
    () => new Intl.DateTimeFormat(intlLocale(locale), { dateStyle: "medium", timeStyle: "short" }),
    [locale],
  );

  // Every write bumps the version, so a new version means new history rows.
  useEffect(() => {
    let live = true;
    // A refetch of the same task keeps its rows on screen until the new ones land.
    setHistory((prev) =>
      prev.kind === "ready" && prev.taskId === task.id ? prev : { kind: "loading" },
    );
    loadHistory(task.id)
      .then((entries) => {
        if (live) {
          setHistory({ kind: "ready", taskId: task.id, entries: visibleTaskHistory(entries).reverse() });
        }
      })
      .catch(() => {
        if (live) setHistory({ kind: "error" });
      });
    return () => {
      live = false;
    };
  }, [task.id, task.version, loadHistory]);

  useEffect(() => {
    let live = true;
    const load = () => {
      void loadSoftClaims(task.id).then((claims) => {
        if (live) setSoftClaims({ taskId: task.id, claims });
      });
    };
    load();
    const timer = window.setInterval(load, SOFT_CLAIMS_POLL_MS);
    return () => {
      live = false;
      window.clearInterval(timer);
    };
  }, [task.id, task.version, loadSoftClaims]);
  const shownClaims = softClaims?.taskId === task.id ? softClaims.claims : [];

  const shown: HistoryState =
    history.kind === "ready" && history.taskId !== task.id ? { kind: "loading" } : history;

  const formatTime = (at: string) => {
    const date = new Date(at);
    return Number.isNaN(date.getTime()) ? at : timeFormat.format(date);
  };

  const saveContract = async () => {
    const edit = contractEdit;
    if (!edit || edit.saving) return;
    const current = task.contracts?.find((c) => c.blockerId === edit.blockerId)?.contract ?? "";
    const next = edit.value.trim();
    if (next === current) {
      setContractEdit(null);
      return;
    }
    setContractEdit({ ...edit, saving: true });
    const ok = await onSetContract(edit.blockerId, next || null);
    setContractEdit((prev) =>
      prev?.blockerId !== edit.blockerId ? prev : ok ? null : { ...prev, saving: false },
    );
  };

  const removeButton = (label: string, onClick: () => void) => (
    <button type="button" className="sw-tasks__icon-btn" aria-label={label} title={label} onClick={onClick}>
      <IconClose size={12} />
    </button>
  );

  return (
    <div className="sw-tasks__detail" data-testid="tasks-detail">
      <div className="sw-tasks__detail-head">
        <button
          type="button"
          className="sw-tasks__icon-btn"
          aria-label={tr("projectTasks.detail.back")}
          title={tr("projectTasks.detail.back")}
          onClick={onBack}
        >
          <IconArrowLeft size={14} />
        </button>
        <span className="sw-tasks__key">{task.key}</span>
        {task.blocked ? <span className="sw-tasks__badge">{tr("projectTasks.blocked")}</span> : null}
        <TaskLandBadges task={task} tr={tr} onOpenSession={onOpenSession} />
      </div>
      <div className="sw-tasks__detail-title">{task.title}</div>

      <dl className="sw-tasks__fields">
        <dt>{tr("projectTasks.detail.status")}</dt>
        <dd>
          <button type="button" className="sw-tasks__field-btn" onClick={(e) => onMenu("status", e)}>
            <span className={`sw-tasks__status sw-tasks__status--${task.status}`}>
              {statusIcon(task.status)}
            </span>
            {tr(taskStatusLabelKey(task.status))}
          </button>
        </dd>

        <dt>{tr("projectTasks.detail.assignee")}</dt>
        <dd className="sw-tasks__field-row">
          <span>{taskAssigneeLabel(task.assignee, tr)}</span>
          {task.assignee.kind !== "human" ? (
            <button type="button" className="sw-tasks__text-btn" onClick={() => onAssign({ kind: "human" })}>
              {tr("projectTasks.menu.assignToMe")}
            </button>
          ) : null}
          {task.assignee.kind !== "none" ? (
            <button type="button" className="sw-tasks__text-btn" onClick={() => onAssign({ kind: "none" })}>
              {tr("projectTasks.menu.unassign")}
            </button>
          ) : null}
        </dd>

        {canStartSession ? (
          <>
            <dt>{tr("projectTasks.detail.session")}</dt>
            <dd className="sw-tasks__field-row" data-testid="tasks-detail-session">
              <button
                type="button"
                className="sw-tasks__text-btn"
                data-testid="tasks-detail-start-session"
                disabled={startingSession}
                aria-busy={startingSession}
                onClick={onStartSession}
              >
                <IconGitBranch size={12} />
                {tr(startingSession ? "projectTasks.menu.startingSession" : "projectTasks.menu.startSession")}
              </button>
              <button
                type="button"
                className="sw-tasks__text-btn"
                data-testid="tasks-detail-assign-session"
                disabled={startingSession}
                onClick={(e) => onMenu("assign", e)}
              >
                {tr("projectTasks.menu.assignSession")}
              </button>
            </dd>
          </>
        ) : null}

        {task.claim ? (
          <>
            <dt>{tr("projectTasks.detail.claim")}</dt>
            <dd className="sw-tasks__field-row" data-testid="tasks-detail-claim">
              <button
                type="button"
                className="sw-tasks__text-btn sw-tasks__claim-link"
                data-testid="tasks-detail-open-session"
                title={tr("projectTasks.detail.openSession", {
                  name:
                    claimSessionName ??
                    tr("projectTasks.actor.session", { id: shortSessionId(task.claim.sessionId) }),
                })}
                onClick={() => {
                  if (task.claim) onOpenSession(task.claim.sessionId);
                }}
              >
                <IconChat size={12} />
                <span className="sw-tasks__claim-name">
                  {claimSessionName ??
                    tr("projectTasks.actor.session", { id: shortSessionId(task.claim.sessionId) })}
                </span>
              </button>
              {task.claim.stale ? (
                <span
                  className="sw-tasks__badge sw-tasks__badge--stale"
                  title={tr("projectTasks.claimStaleHint", { id: shortSessionId(task.claim.sessionId) })}
                >
                  {tr("projectTasks.claimStale")}
                </span>
              ) : null}
              <button type="button" className="sw-tasks__text-btn" onClick={onRelease}>
                {tr("projectTasks.menu.releaseClaim")}
              </button>
            </dd>
          </>
        ) : null}

        <dt>{tr("projectTasks.detail.parent")}</dt>
        <dd>
          {parent ? (
            <ul className="sw-tasks__links">
              <TaskLink
                task={parent}
                statusIcon={statusIcon}
                onOpen={() => onOpenTask(parent.id)}
                trailing={removeButton(tr("projectTasks.detail.removeParent"), onClearParent)}
              />
            </ul>
          ) : (
            <div className="sw-tasks__field-row">
              <span className="sw-tasks__muted">{tr("projectTasks.detail.none")}</span>
              {children.length === 0 ? (
                <button type="button" className="sw-tasks__text-btn" onClick={(e) => onMenu("parent", e)}>
                  {tr("projectTasks.menu.setParent")}
                </button>
              ) : null}
            </div>
          )}
        </dd>
      </dl>

      <section className="sw-tasks__section">
        <div className="sw-tasks__section-head">
          <span>{tr("projectTasks.detail.blockers")}</span>
          <button
            type="button"
            className="sw-tasks__text-btn"
            data-testid="tasks-detail-add-blocker"
            onClick={(e) => onMenu("blocker", e)}
          >
            <IconPlus size={12} />
            {tr("projectTasks.menu.addBlocker")}
          </button>
        </div>
        {blockers.length > 0 ? (
          <ul className="sw-tasks__links">
            {blockers.map((b) => (
              <TaskLink
                key={b.id}
                task={b}
                statusIcon={statusIcon}
                onOpen={() => onOpenTask(b.id)}
                trailing={removeButton(tr("projectTasks.detail.removeBlocker", { key: b.key }), () =>
                  onRemoveBlocker(b.id),
                )}
                below={
                  <EdgeContractRow
                    tr={tr}
                    blocker={b}
                    contract={task.contracts?.find((c) => c.blockerId === b.id)}
                    edit={contractEdit?.blockerId === b.id ? contractEdit : null}
                    formatTime={formatTime}
                    onEdit={() =>
                      setContractEdit({
                        blockerId: b.id,
                        value: task.contracts?.find((c) => c.blockerId === b.id)?.contract ?? "",
                        saving: false,
                      })
                    }
                    onChange={(value) =>
                      setContractEdit((prev) => (prev?.blockerId === b.id ? { ...prev, value } : prev))
                    }
                    onSave={() => void saveContract()}
                    onCancel={() => setContractEdit(null)}
                  />
                }
              />
            ))}
          </ul>
        ) : (
          <div className="sw-tasks__muted">{tr("projectTasks.detail.none")}</div>
        )}
      </section>

      {children.length > 0 ? (
        <section className="sw-tasks__section">
          <div className="sw-tasks__section-head">
            <span>{tr("projectTasks.detail.children")}</span>
          </div>
          <ul className="sw-tasks__links">
            {children.map((c) => (
              <TaskLink key={c.id} task={c} statusIcon={statusIcon} onOpen={() => onOpenTask(c.id)} />
            ))}
          </ul>
        </section>
      ) : null}

      {fixesTask ? (
        <section className="sw-tasks__section" data-testid="tasks-detail-fixes">
          <div className="sw-tasks__section-head">
            <span>{tr("projectTasks.detail.fixes")}</span>
          </div>
          <ul className="sw-tasks__links">
            <TaskLink task={fixesTask} statusIcon={statusIcon} onOpen={() => onOpenTask(fixesTask.id)} />
          </ul>
        </section>
      ) : null}

      {fixedBy.length > 0 || canOpenFix(task) ? (
        <section className="sw-tasks__section" data-testid="tasks-detail-fixed-by">
          <div className="sw-tasks__section-head">
            <span>{tr("projectTasks.detail.fixedBy")}</span>
            {canOpenFix(task) ? (
              <button
                type="button"
                className="sw-tasks__text-btn"
                data-testid="tasks-detail-open-fix"
                disabled={fixing}
                title={tr("projectTasks.detail.openFixHint")}
                onClick={onOpenFix}
              >
                <IconPlus size={12} />
                {tr(fixing ? "projectTasks.menu.openingFix" : "projectTasks.menu.openFix")}
              </button>
            ) : null}
          </div>
          {fixedBy.length > 0 ? (
            <ul className="sw-tasks__links">
              {fixedBy.map((f) => (
                <TaskLink key={f.id} task={f} statusIcon={statusIcon} onOpen={() => onOpenTask(f.id)} />
              ))}
            </ul>
          ) : (
            <div className="sw-tasks__muted">{tr("projectTasks.detail.none")}</div>
          )}
        </section>
      ) : null}

      {shownClaims.length > 0 ? (
        <section className="sw-tasks__section" data-testid="tasks-detail-soft-claims">
          <div className="sw-tasks__section-head" title={tr("projectTasks.detail.softClaimsHint")}>
            <span>{tr("projectTasks.detail.softClaims")}</span>
          </div>
          <ul className="sw-tasks__links">
            {shownClaims.map((claim, i) => (
              <li key={`${claim.expiresAt}-${i}`} className="sw-tasks__history-item">
                <div className="sw-tasks__history-line">{claim.files.join(", ")}</div>
                {claim.note ? <div className="sw-tasks__contract-text">{claim.note}</div> : null}
                <div className="sw-tasks__history-meta">
                  {tr("projectTasks.detail.softClaimUntil", { time: formatTime(claim.expiresAt) })}
                </div>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {task.breakdownFlag ? (
        <div className="sw-tasks__banner sw-tasks__banner--warn" data-testid="tasks-breakdown-flag">
          <div>{tr("projectTasks.detail.breakdownFlag", { reason: task.breakdownFlag.reason })}</div>
          {(() => {
            const replan = tasks.find((t) => t.key === task.breakdownFlag?.replanKey);
            return replan ? (
              <button
                type="button"
                className="sw-tasks__text-btn"
                onClick={() => onOpenTask(replan.id)}
              >
                {tr("projectTasks.detail.replanTask", { key: replan.key })}
              </button>
            ) : (
              <span className="sw-tasks__muted">
                {tr("projectTasks.detail.replanTask", { key: task.breakdownFlag.replanKey })}
              </span>
            );
          })()}
        </div>
      ) : null}

      {task.specDrift ? (
        <div className="sw-tasks__banner sw-tasks__banner--warn" data-testid="tasks-spec-drift">
          {tr("projectTasks.badge.specDrift")}
        </div>
      ) : null}

      {task.handoffNote ? (
        <section className="sw-tasks__section" data-testid="tasks-handoff">
          <div className="sw-tasks__section-head">
            <span>{tr("projectTasks.detail.handoff")}</span>
            {task.handoffNote.commit ? (
              <span className="sw-tasks__muted">
                {tr("projectTasks.detail.handoffCommit", {
                  commit: task.handoffNote.commit.slice(0, 8),
                })}
              </span>
            ) : null}
          </div>
          <dl className="sw-tasks__fields">
            {task.handoffNote.interfaces ? (
              <>
                <dt>{tr("projectTasks.detail.handoffInterfaces")}</dt>
                <dd>{task.handoffNote.interfaces}</dd>
              </>
            ) : null}
            {task.handoffNote.decisions ? (
              <>
                <dt>{tr("projectTasks.detail.handoffDecisions")}</dt>
                <dd>{task.handoffNote.decisions}</dd>
              </>
            ) : null}
            {task.handoffNote.touchedFiles.length > 0 ? (
              <>
                <dt>{tr("projectTasks.detail.handoffFiles")}</dt>
                <dd>{task.handoffNote.touchedFiles.join(", ")}</dd>
              </>
            ) : null}
            {task.handoffNote.followUps ? (
              <>
                <dt>{tr("projectTasks.detail.handoffFollowUps")}</dt>
                <dd>{task.handoffNote.followUps}</dd>
              </>
            ) : null}
            {task.handoffNote.summary ? (
              <>
                <dt>{tr("projectTasks.detail.handoff")}</dt>
                <dd>{task.handoffNote.summary}</dd>
              </>
            ) : null}
          </dl>
        </section>
      ) : null}

      <section className="sw-tasks__section">
        <div className="sw-tasks__section-head">
          <span className="sw-tasks__section-title">
            <IconHistory size={12} />
            {tr("projectTasks.detail.history")}
          </span>
        </div>
        {shown.kind === "loading" ? (
          <div className="sw-tasks__muted">{tr("projectTasks.detail.historyLoading")}</div>
        ) : shown.kind === "error" ? (
          <div className="sw-tasks__muted">{tr("projectTasks.detail.historyError")}</div>
        ) : shown.entries.length === 0 ? (
          <div className="sw-tasks__muted">{tr("projectTasks.detail.historyEmpty")}</div>
        ) : (
          <ol className="sw-tasks__history" data-testid="tasks-history">
            {shown.entries.map((entry) => (
              <li key={entry.id} className="sw-tasks__history-item">
                <div className="sw-tasks__history-meta">
                  <span className="sw-tasks__history-actor">{taskActorLabel(entry.actor, tr)}</span>
                  <time dateTime={entry.at}>{formatTime(entry.at)}</time>
                </div>
                {describeTaskHistory(entry, tr).map((line, i) => (
                  <div key={i} className="sw-tasks__history-line">
                    {line}
                  </div>
                ))}
              </li>
            ))}
          </ol>
        )}
      </section>
    </div>
  );
}
