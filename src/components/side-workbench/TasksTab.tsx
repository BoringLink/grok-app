/**
 * Tasks side tab — the current project's tasks from the host task store,
 * grouped by status. Works without an open chat: it only needs a project.
 *
 * Row actions go through the shared ContextMenu (status flyout,
 * assignment, parent / blocker pickers, rename, delete); delete confirms in a
 * GlassModal. A child shows its parent as a key chip (statuses can differ, so
 * children are not nested). Clicking a title opens the task's detail view in
 * place of the list. Layout reuses the `.sw-skills` side-tab rhythm (head +
 * scroll list) under `.sw-tasks`.
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { createT, type Locale, type MessageKey } from "@/i18n";
import { ContextMenu, type ContextMenuItem } from "@/components/ContextMenu";
import { useRowActionShortcuts } from "@/hooks/useRowActionShortcuts";
import { withMenuShortcut } from "@/lib/rowActionShortcuts";
import { GlassModal } from "@/components/GlassModal";
import {
  IconChat,
  IconChevronDown,
  IconChevronRight,
  IconCircle,
  IconCircleCheck,
  IconCircleDashed,
  IconCircleDot,
  IconCircleHalf,
  IconCircleX,
  IconClose,
  IconEdit,
  IconGitBranch,
  IconLink,
  IconListCheck,
  IconListTree,
  IconMore,
  IconPlus,
  IconRobot,
  IconTrash,
  IconUser,
} from "@/components/icons";
import { useProjectTasks, type TaskViewError } from "@/hooks/useProjectTasks";
import * as api from "@/lib/api";
import {
  TASK_STATUSES,
  blockerCandidates,
  canOpenFix,
  canStartTaskSession,
  groupTasksByStatus,
  parentCandidates,
  shortSessionId,
  taskAssigneeLabel,
  taskStatusLabelKey,
  unfinishedBlockers,
  type ProjectTask,
  type TaskSessionOption,
  type TaskStatus,
} from "@/lib/projectTasks";
import { TaskDetail, type TaskDetailMenu } from "./TaskDetail";
import { TaskLandBadges } from "./TaskLandBadges";

export type TasksTabProps = {
  locale: Locale | string;
  /** Project root (not a chat worktree); `null` when no project is bound. */
  projectPath: string | null;
  /** SSH remote project: the host-local store does not serve it yet. */
  remote?: boolean;
};

type MenuState = {
  x: number;
  y: number;
  taskId: string;
  kind: "row" | TaskDetailMenu;
};

const ERROR_KEYS: Record<TaskViewError, MessageKey> = {
  version_conflict: "projectTasks.error.versionConflict",
  not_found: "projectTasks.error.notFound",
  invalid_input: "projectTasks.error.invalidInput",
  invalid_relation: "projectTasks.error.invalidRelation",
  already_claimed: "projectTasks.error.alreadyClaimed",
  not_ready: "projectTasks.error.notReady",
  forbidden: "projectTasks.error.forbidden",
  no_git: "projectTasks.error.noGit",
  retry_later: "projectTasks.error.retryLater",
  start_failed: "projectTasks.error.startFailed",
  storage: "projectTasks.error.storage",
  unknown: "projectTasks.error.unknown",
};

/** Finished work starts folded so open work stays on screen. */
const DEFAULT_COLLAPSED: readonly TaskStatus[] = ["done", "canceled"];

function statusIcon(status: TaskStatus, size = 14): ReactNode {
  switch (status) {
    case "backlog":
      return <IconCircleDashed size={size} />;
    case "todo":
      return <IconCircle size={size} />;
    case "in_progress":
      return <IconCircleHalf size={size} />;
    case "in_review":
      return <IconCircleDot size={size} />;
    case "done":
      return <IconCircleCheck size={size} />;
    case "canceled":
      return <IconCircleX size={size} />;
  }
}

function anchorBelow(e: ReactMouseEvent<HTMLElement>): { x: number; y: number } {
  const rect = e.currentTarget.getBoundingClientRect();
  return { x: rect.left, y: rect.bottom + 4 };
}

export function TasksTab({ locale, projectPath, remote = false }: TasksTabProps) {
  const tr = useMemo(() => createT((locale as Locale) || "en"), [locale]);
  const {
    available,
    ready,
    tasks,
    error,
    clearError,
    create,
    update,
    remove,
    addBlocker,
    removeBlocker,
    setContract,
    setParent,
    createFix,
    release,
    startSession,
    assignSession,
    projectSessions,
    history,
    softClaims,
  } = useProjectTasks(remote ? null : projectPath);
  const groups = useMemo(() => groupTasksByStatus(tasks), [tasks]);
  const byId = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks]);
  const [draft, setDraft] = useState("");
  const [adding, setAdding] = useState(false);
  const [collapsed, setCollapsed] = useState<ReadonlySet<TaskStatus>>(
    () => new Set(DEFAULT_COLLAPSED),
  );
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [renaming, setRenaming] = useState<{ id: string; value: string } | null>(null);
  const [pendingDelete, setPendingDelete] = useState<ProjectTask | null>(null);
  const [detailId, setDetailId] = useState<string | null>(null);
  /** Tasks whose session start is in flight (one start per task at a time). */
  const [starting, setStarting] = useState<ReadonlySet<string>>(() => new Set());
  /** A fix task is being opened (one at a time). */
  const [fixing, setFixing] = useState(false);
  /** `null` while the picker list loads. */
  const [sessions, setSessions] = useState<TaskSessionOption[] | null>(null);
  const sessionsSeq = useRef(0);
  const addInputRef = useRef<HTMLInputElement>(null);

  const menuTask = menu ? tasks.find((t) => t.id === menu.taskId) ?? null : null;
  /** Gone (deleted elsewhere) → back to the list. */
  const detailTask = detailId ? tasks.find((t) => t.id === detailId) ?? null : null;
  const detailClaimSession = detailTask?.claim?.sessionId ?? null;

  const loadSessions = useCallback(() => {
    const seq = ++sessionsSeq.current;
    setSessions(null);
    void projectSessions().then((rows) => {
      if (seq === sessionsSeq.current) setSessions(rows);
    });
  }, [projectSessions]);

  useEffect(() => {
    if (detailClaimSession) loadSessions();
  }, [detailClaimSession, loadSessions]);

  useRowActionShortcuts({
    enabled: !renaming,
    onAction: (target, action) => {
      if (target.kind !== "task") return false;
      const task = tasks.find((t) => t.id === target.id);
      if (!task) return false;
      if (action === "rename") {
        setRenaming({ id: task.id, value: task.title });
        return true;
      }
      if (action === "delete") {
        setPendingDelete(task);
        return true;
      }
      return false;
    },
  });

  const showMenu = (next: MenuState) => {
    setMenu(next);
    if (next.kind === "row" || next.kind === "assign") loadSessions();
  };

  const startTaskSession = async (task: ProjectTask) => {
    if (starting.has(task.id)) return;
    setStarting((prev) => new Set(prev).add(task.id));
    try {
      await startSession(task);
    } finally {
      setStarting((prev) => {
        const next = new Set(prev);
        next.delete(task.id);
        return next;
      });
    }
  };

  const openFix = async (task: ProjectTask) => {
    if (fixing) return;
    setFixing(true);
    try {
      const fix = await createFix(task);
      if (fix) setDetailId(fix.id);
    } finally {
      setFixing(false);
    }
  };

  const openSession = (sessionId: string) => {
    void api.tasksOpenSession(sessionId).catch(() => undefined);
  };

  const sessionName = (sessionId: string) =>
    sessions?.find((s) => s.id === sessionId)?.title.trim() ||
    tr("projectTasks.actor.session", { id: shortSessionId(sessionId) });

  const submitDraft = async () => {
    const title = draft.trim();
    if (!title || adding) return;
    setAdding(true);
    const ok = await create(title);
    setAdding(false);
    if (ok) setDraft("");
    addInputRef.current?.focus();
  };

  const onAddKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Enter") {
      e.preventDefault();
      void submitDraft();
    } else if (e.key === "Escape") {
      setDraft("");
    }
  };

  const commitRename = async () => {
    const current = renaming;
    if (!current) return;
    setRenaming(null);
    const task = tasks.find((t) => t.id === current.id);
    const title = current.value.trim();
    if (!task || !title || title === task.title) return;
    await update(task, { title });
  };

  const onRenameKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Enter") {
      e.preventDefault();
      void commitRename();
    } else if (e.key === "Escape") {
      e.preventDefault();
      setRenaming(null);
    }
  };

  const toggleSection = (status: TaskStatus) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(status)) next.delete(status);
      else next.add(status);
      return next;
    });
  };

  const statusItems = (task: ProjectTask): ContextMenuItem[] =>
    TASK_STATUSES.map((status) => ({
      id: `status-${status}`,
      label: tr(taskStatusLabelKey(status)),
      icon: <span className={`sw-tasks__status sw-tasks__status--${status}`}>{statusIcon(status)}</span>,
      onClick: () => {
        if (status !== task.status) void update(task, { status });
      },
    }));

  const taskPickItem = (candidate: ProjectTask, onPick: () => void): ContextMenuItem => ({
    id: `task-${candidate.id}`,
    label: `${candidate.key}  ${candidate.title}`,
    icon: (
      <span className={`sw-tasks__status sw-tasks__status--${candidate.status}`}>
        {statusIcon(candidate.status)}
      </span>
    ),
    onClick: onPick,
  });

  const noCandidates: ContextMenuItem = {
    id: "none",
    label: tr("projectTasks.menu.noCandidates"),
    disabled: true,
  };

  const parentItems = (task: ProjectTask): ContextMenuItem[] => {
    const items = parentCandidates(task, tasks).map((p) =>
      taskPickItem(p, () => void setParent(task, p.id)),
    );
    if (task.parentId) {
      items.unshift({
        id: "clear-parent",
        label: tr("projectTasks.menu.clearParent"),
        onClick: () => void setParent(task, null),
      });
    }
    return items.length > 0 ? items : [noCandidates];
  };

  const blockerItems = (task: ProjectTask): ContextMenuItem[] => {
    const items = blockerCandidates(task, tasks).map((b) =>
      taskPickItem(b, () => void addBlocker(task, b.id)),
    );
    return items.length > 0 ? items : [noCandidates];
  };

  const sessionItems = (task: ProjectTask): ContextMenuItem[] => {
    if (sessions === null) {
      return [{ id: "loading", label: tr("projectTasks.menu.loadingSessions"), disabled: true }];
    }
    if (sessions.length === 0) {
      return [{ id: "none", label: tr("projectTasks.menu.noSessions"), disabled: true }];
    }
    return sessions.map((s) => ({
      id: `session-${s.id}`,
      label: s.title.trim() || tr("projectTasks.actor.session", { id: shortSessionId(s.id) }),
      icon: s.worktreeBranch ? <IconGitBranch size={14} /> : <IconRobot size={14} />,
      onClick: () => void assignSession(task, s.id),
    }));
  };

  const sessionActionItems = (task: ProjectTask): ContextMenuItem[] => {
    const items: ContextMenuItem[] = [];
    if (canStartTaskSession(task)) {
      const busy = starting.has(task.id);
      items.push(
        {
          id: "start-session",
          label: tr(busy ? "projectTasks.menu.startingSession" : "projectTasks.menu.startSession"),
          icon: <IconGitBranch size={14} />,
          disabled: busy,
          onClick: () => void startTaskSession(task),
        },
        {
          id: "assign-session",
          label: tr("projectTasks.menu.assignSession"),
          icon: <IconRobot size={14} />,
          disabled: busy,
          children: sessionItems(task),
        },
      );
    }
    const claim = task.claim;
    if (claim) {
      items.push({
        id: "open-session",
        label: tr("projectTasks.menu.openSession"),
        icon: <IconChat size={14} />,
        onClick: () => openSession(claim.sessionId),
      });
    }
    return items;
  };

  const menuItems = (): ContextMenuItem[] => {
    if (!menu || !menuTask) return [];
    if (menu.kind === "status") return statusItems(menuTask);
    if (menu.kind === "parent") return parentItems(menuTask);
    if (menu.kind === "blocker") return blockerItems(menuTask);
    if (menu.kind === "assign") return sessionItems(menuTask);
    const sessionActions = sessionActionItems(menuTask);
    const assignItem: ContextMenuItem =
      menuTask.assignee.kind === "human"
        ? {
            id: "unassign",
            label: tr("projectTasks.menu.unassign"),
            icon: <IconUser size={14} />,
            onClick: () => void update(menuTask, { assignee: { kind: "none" } }),
          }
        : {
            id: "assign-me",
            label: tr("projectTasks.menu.assignToMe"),
            icon: <IconUser size={14} />,
            onClick: () => void update(menuTask, { assignee: { kind: "human" } }),
          };
    return [
      {
        id: "status",
        label: tr("projectTasks.menu.status"),
        icon: statusIcon(menuTask.status),
        children: statusItems(menuTask),
      },
      ...(sessionActions.length > 0 ? [{ separator: true }, ...sessionActions] : []),
      { separator: true },
      assignItem,
      ...(menuTask.claim
        ? [
            {
              id: "release",
              label: tr("projectTasks.menu.releaseClaim"),
              icon: <IconRobot size={14} />,
              onClick: () => void release(menuTask),
            },
          ]
        : []),
      {
        id: "parent",
        label: tr("projectTasks.menu.setParent"),
        icon: <IconListTree size={14} />,
        children: parentItems(menuTask),
      },
      {
        id: "blocker",
        label: tr("projectTasks.menu.addBlocker"),
        icon: <IconLink size={14} />,
        children: blockerItems(menuTask),
      },
      ...(canOpenFix(menuTask)
        ? [
            {
              id: "fix",
              label: tr(fixing ? "projectTasks.menu.openingFix" : "projectTasks.menu.openFix"),
              icon: <IconPlus size={14} />,
              disabled: fixing,
              onClick: () => void openFix(menuTask),
            },
          ]
        : []),
      { separator: true },
      withMenuShortcut(
        {
          id: "rename",
          label: tr("projectTasks.menu.rename"),
          icon: <IconEdit size={14} />,
          onClick: () => setRenaming({ id: menuTask.id, value: menuTask.title }),
        },
        "rename",
      ),
      withMenuShortcut(
        {
          id: "delete",
          label: tr("projectTasks.menu.delete"),
          icon: <IconTrash size={14} />,
          danger: true,
          onClick: () => setPendingDelete(menuTask),
        },
        "delete",
      ),
    ];
  };

  const head = (
    <div className="sw-skills__head sw-tasks__head">
      <div className="sw-skills__title-row">
        <IconListCheck size={16} />
        <span className="sw-skills__title">{tr("projectTasks.title")}</span>
        {available && ready ? (
          <span className="sw-skills__count">{tasks.length}</span>
        ) : null}
      </div>
      {available ? (
        <label className="sw-skills__filter sw-tasks__add">
          <IconPlus size={14} />
          <input
            ref={addInputRef}
            type="text"
            value={draft}
            disabled={!ready || adding}
            placeholder={tr("projectTasks.addPlaceholder")}
            aria-label={tr("projectTasks.addAria")}
            data-testid="tasks-add-input"
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={onAddKeyDown}
          />
        </label>
      ) : null}
      {error ? (
        <div className="sw-tasks__error" role="alert" data-testid="tasks-error">
          <span>{tr(ERROR_KEYS[error])}</span>
          <button
            type="button"
            className="sw-tasks__icon-btn"
            aria-label={tr("common.close")}
            onClick={clearError}
          >
            <IconClose size={12} />
          </button>
        </div>
      ) : null}
    </div>
  );

  let body: ReactNode;
  if (remote) {
    body = (
      <div className="sw-skills__empty">
        <div className="sw-skills__empty-title">{tr("projectTasks.remoteUnsupported")}</div>
      </div>
    );
  } else if (!projectPath) {
    body = (
      <div className="sw-skills__empty">
        <div className="sw-skills__empty-title">{tr("projectTasks.noProject")}</div>
        <div className="sw-skills__empty-hint">{tr("projectTasks.noProjectHint")}</div>
      </div>
    );
  } else if (!available) {
    body = (
      <div className="sw-skills__empty">
        <div className="sw-skills__empty-title">{tr("projectTasks.desktopOnly")}</div>
      </div>
    );
  } else if (!ready) {
    body = <div className="sw-skills__empty">{tr("projectTasks.loading")}</div>;
  } else if (tasks.length === 0) {
    body = (
      <div className="sw-skills__empty" data-testid="tasks-empty">
        <div className="sw-skills__empty-title">{tr("projectTasks.empty")}</div>
        <div className="sw-skills__empty-hint">{tr("projectTasks.emptyHint")}</div>
      </div>
    );
  } else if (detailTask) {
    const openMenu = (kind: TaskDetailMenu, e: ReactMouseEvent<HTMLElement>) =>
      showMenu({ ...anchorBelow(e), taskId: detailTask.id, kind });
    body = (
      <TaskDetail
        locale={locale}
        tr={tr}
        task={detailTask}
        tasks={tasks}
        statusIcon={statusIcon}
        onBack={() => setDetailId(null)}
        onOpenTask={setDetailId}
        onMenu={openMenu}
        onAssign={(assignee) => void update(detailTask, { assignee })}
        onRelease={() => void release(detailTask)}
        canStartSession={canStartTaskSession(detailTask)}
        startingSession={starting.has(detailTask.id)}
        onStartSession={() => void startTaskSession(detailTask)}
        claimSessionName={detailClaimSession ? sessionName(detailClaimSession) : null}
        onOpenSession={openSession}
        onRemoveBlocker={(blockerId) => void removeBlocker(detailTask, blockerId)}
        onSetContract={(blockerId, contract) => setContract(detailTask, blockerId, contract)}
        onOpenFix={() => void openFix(detailTask)}
        fixing={fixing}
        onClearParent={() => void setParent(detailTask, null)}
        loadHistory={history}
        loadSoftClaims={softClaims}
      />
    );
  } else {
    body = groups.map(({ status, tasks: rows }) => {
      const open = !collapsed.has(status);
      return (
        <section key={status} className="sw-tasks__group" data-status={status}>
          <button
            type="button"
            className="sw-tasks__group-head"
            aria-expanded={open}
            onClick={() => toggleSection(status)}
          >
            {open ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
            <span className={`sw-tasks__status sw-tasks__status--${status}`}>
              {statusIcon(status)}
            </span>
            <span className="sw-tasks__group-label">{tr(taskStatusLabelKey(status))}</span>
            <span className="sw-tasks__group-count">{rows.length}</span>
          </button>
          {open && rows.length > 0 ? (
            <ul className="sw-tasks__rows">
              {rows.map((task) => {
                const stale = task.claim?.stale ? task.claim : null;
                const assignee = stale
                  ? `${taskAssigneeLabel(task.assignee, tr)} · ${tr("projectTasks.claimStaleHint", {
                      id: shortSessionId(stale.sessionId),
                    })}`
                  : taskAssigneeLabel(task.assignee, tr);
                const isRenaming = renaming?.id === task.id;
                const parent = task.parentId ? byId.get(task.parentId) : undefined;
                return (
                  <li
                    key={task.id}
                    className="sw-tasks__row"
                    data-testid="tasks-row"
                    data-task-id={task.id}
                    data-task-key={task.key}
                    tabIndex={0}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      showMenu({ x: e.clientX, y: e.clientY, taskId: task.id, kind: "row" });
                    }}
                  >
                    <button
                      type="button"
                      className={`sw-tasks__icon-btn sw-tasks__status sw-tasks__status--${task.status}`}
                      aria-label={tr("projectTasks.statusAria", { key: task.key })}
                      title={tr(taskStatusLabelKey(task.status))}
                      onClick={(e) =>
                        setMenu({ ...anchorBelow(e), taskId: task.id, kind: "status" })
                      }
                    >
                      {statusIcon(task.status)}
                    </button>
                    <span className="sw-tasks__key">{task.key}</span>
                    {isRenaming ? (
                      <input
                        className="sw-tasks__rename"
                        type="text"
                        autoFocus
                        value={renaming.value}
                        aria-label={tr("projectTasks.renameAria", { key: task.key })}
                        onChange={(e) => setRenaming({ id: task.id, value: e.target.value })}
                        onKeyDown={onRenameKeyDown}
                        onBlur={() => void commitRename()}
                      />
                    ) : (
                      <button
                        type="button"
                        className="sw-tasks__title sw-tasks__title-btn"
                        title={task.title}
                        aria-label={tr("projectTasks.openAria", { key: task.key })}
                        onClick={() => setDetailId(task.id)}
                      >
                        {task.title}
                      </button>
                    )}
                    {parent ? (
                      <span
                        className="sw-tasks__chip"
                        title={tr("projectTasks.parentChip", { key: parent.key })}
                        data-testid="tasks-parent-chip"
                      >
                        ↳ {parent.key}
                      </span>
                    ) : null}
                    {task.breakdownFlag ? (
                      <span
                        className="sw-tasks__badge sw-tasks__badge--flag"
                        data-testid="tasks-breakdown-badge"
                        title={task.breakdownFlag.reason}
                      >
                        {tr("projectTasks.badge.breakdown")}
                      </span>
                    ) : null}
                    {task.blocked ? (
                      <span
                        className="sw-tasks__badge"
                        data-testid="tasks-blocked-badge"
                        title={tr("projectTasks.blockedBy", {
                          keys: unfinishedBlockers(task, tasks)
                            .map((b) => b.key)
                            .join(", "),
                        })}
                      >
                        {tr("projectTasks.blocked")}
                      </span>
                    ) : null}
                    <TaskLandBadges task={task} tr={tr} onOpenSession={openSession} />
                    <span
                      className={`sw-tasks__assignee sw-tasks__assignee--${task.assignee.kind}${
                        stale ? " sw-tasks__assignee--stale" : ""
                      }`}
                      title={assignee}
                      aria-label={assignee}
                      role="img"
                    >
                      {task.assignee.kind === "session" ? (
                        <IconRobot size={14} />
                      ) : (
                        <IconUser size={14} />
                      )}
                    </span>
                    <button
                      type="button"
                      className="sw-tasks__icon-btn sw-tasks__more"
                      aria-label={tr("projectTasks.rowActions")}
                      onClick={(e) =>
                        showMenu({ ...anchorBelow(e), taskId: task.id, kind: "row" })
                      }
                    >
                      <IconMore size={14} />
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : null}
        </section>
      );
    });
  }

  return (
    <div className="sw-skills sw-tasks" data-testid="side-tasks-tab">
      {head}
      <div className="sw-tasks__list">{body}</div>
      <ContextMenu
        open={!!menu && !!menuTask}
        x={menu?.x ?? 0}
        y={menu?.y ?? 0}
        items={menuItems()}
        onClose={() => setMenu(null)}
      />
      <GlassModal
        open={!!pendingDelete}
        onClose={() => setPendingDelete(null)}
        title={tr("projectTasks.deleteTitle")}
        size="sm"
        closeLabel={tr("common.close")}
        footer={
          <>
            <button
              type="button"
              className="btn btn--ghost"
              onClick={() => setPendingDelete(null)}
            >
              {tr("common.cancel")}
            </button>
            <button
              type="button"
              className="btn btn--solid btn--danger"
              data-testid="tasks-delete-confirm"
              onClick={() => {
                const task = pendingDelete;
                setPendingDelete(null);
                if (task) void remove(task);
              }}
            >
              {tr("projectTasks.menu.delete")}
            </button>
          </>
        }
      >
        <p className="rp-modal-copy">
          {pendingDelete
            ? tr("projectTasks.deleteMessage", {
                key: pendingDelete.key,
                title: pendingDelete.title,
              })
            : null}
        </p>
      </GlassModal>
    </div>
  );
}
