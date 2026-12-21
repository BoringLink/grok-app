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
  taskChildren,
  taskStatusLabelKey,
  type ProjectTask,
  visibleTaskHistory,
  type TaskHistoryEntry,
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
  onClearParent: () => void;
  loadHistory: (taskId: string) => Promise<TaskHistoryEntry[]>;
};

type HistoryState =
  | { kind: "loading" }
  | { kind: "error" }
  | { kind: "ready"; taskId: string; entries: TaskHistoryEntry[] };

function TaskLink({
  task,
  statusIcon,
  onOpen,
  trailing,
}: {
  task: ProjectTask;
  statusIcon: TaskDetailProps["statusIcon"];
  onOpen: () => void;
  trailing?: ReactNode;
}) {
  return (
    <li className="sw-tasks__link">
      <button type="button" className="sw-tasks__link-main" onClick={onOpen}>
        <span className={`sw-tasks__status sw-tasks__status--${task.status}`}>
          {statusIcon(task.status)}
        </span>
        <span className="sw-tasks__key">{task.key}</span>
        <span className="sw-tasks__title">{task.title}</span>
      </button>
      {trailing}
    </li>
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
  onClearParent,
  loadHistory,
}: TaskDetailProps) {
  const [history, setHistory] = useState<HistoryState>({ kind: "loading" });
  const byId = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks]);
  const parent = task.parentId ? byId.get(task.parentId) ?? null : null;
  const blockers = task.blockedBy
    .map((id) => byId.get(id))
    .filter((t): t is ProjectTask => !!t);
  const children = taskChildren(task, tasks);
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

  const shown: HistoryState =
    history.kind === "ready" && history.taskId !== task.id ? { kind: "loading" } : history;

  const formatTime = (at: string) => {
    const date = new Date(at);
    return Number.isNaN(date.getTime()) ? at : timeFormat.format(date);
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
