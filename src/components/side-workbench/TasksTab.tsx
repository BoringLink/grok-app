/**
 * Tasks side tab — the current project's tasks from the host task store,
 * grouped by status. Works without an open chat: it only needs a project.
 *
 * Row actions go through the shared ContextMenu (status / priority flyouts,
 * rename, delete); delete confirms in a GlassModal. Layout reuses the
 * `.sw-skills` side-tab rhythm (head + scroll list) under `.sw-tasks`.
 */

import {
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { createT, type Locale, type MessageKey } from "@/i18n";
import { ContextMenu, type ContextMenuItem } from "@/components/ContextMenu";
import { GlassModal } from "@/components/GlassModal";
import {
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
  IconListCheck,
  IconMore,
  IconPlus,
  IconPriorityHigh,
  IconPriorityLow,
  IconPriorityMedium,
  IconPriorityNone,
  IconPriorityUrgent,
  IconRobot,
  IconTrash,
  IconUser,
} from "@/components/icons";
import { useProjectTasks } from "@/hooks/useProjectTasks";
import {
  TASK_PRIORITIES,
  TASK_STATUSES,
  groupTasksByStatus,
  taskAssigneeLabel,
  taskPriorityLabelKey,
  taskStatusLabelKey,
  type ProjectTask,
  type TaskErrorCode,
  type TaskPriority,
  type TaskStatus,
} from "@/lib/projectTasks";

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
  kind: "row" | "status" | "priority";
};

const ERROR_KEYS: Record<TaskErrorCode, MessageKey> = {
  version_conflict: "projectTasks.error.versionConflict",
  not_found: "projectTasks.error.notFound",
  invalid_input: "projectTasks.error.invalidInput",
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

function priorityIcon(priority: TaskPriority, size = 14): ReactNode {
  switch (priority) {
    case 1:
      return <IconPriorityUrgent size={size} />;
    case 2:
      return <IconPriorityHigh size={size} />;
    case 3:
      return <IconPriorityMedium size={size} />;
    case 4:
      return <IconPriorityLow size={size} />;
    default:
      return <IconPriorityNone size={size} />;
  }
}

function anchorBelow(e: ReactMouseEvent<HTMLElement>): { x: number; y: number } {
  const rect = e.currentTarget.getBoundingClientRect();
  return { x: rect.left, y: rect.bottom + 4 };
}

export function TasksTab({ locale, projectPath, remote = false }: TasksTabProps) {
  const tr = useMemo(() => createT((locale as Locale) || "en"), [locale]);
  const { available, ready, tasks, error, clearError, create, update, remove } =
    useProjectTasks(remote ? null : projectPath);
  const groups = useMemo(() => groupTasksByStatus(tasks), [tasks]);
  const [draft, setDraft] = useState("");
  const [adding, setAdding] = useState(false);
  const [collapsed, setCollapsed] = useState<ReadonlySet<TaskStatus>>(
    () => new Set(DEFAULT_COLLAPSED),
  );
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [renaming, setRenaming] = useState<{ id: string; value: string } | null>(null);
  const [pendingDelete, setPendingDelete] = useState<ProjectTask | null>(null);
  const addInputRef = useRef<HTMLInputElement>(null);

  const menuTask = menu ? tasks.find((t) => t.id === menu.taskId) ?? null : null;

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

  const priorityItems = (task: ProjectTask): ContextMenuItem[] =>
    TASK_PRIORITIES.map((priority) => ({
      id: `priority-${priority}`,
      label: tr(taskPriorityLabelKey(priority)),
      icon: priorityIcon(priority),
      onClick: () => {
        if (priority !== task.priority) void update(task, { priority });
      },
    }));

  const menuItems = (): ContextMenuItem[] => {
    if (!menu || !menuTask) return [];
    if (menu.kind === "status") return statusItems(menuTask);
    if (menu.kind === "priority") return priorityItems(menuTask);
    return [
      {
        id: "status",
        label: tr("projectTasks.menu.status"),
        icon: statusIcon(menuTask.status),
        children: statusItems(menuTask),
      },
      {
        id: "priority",
        label: tr("projectTasks.menu.priority"),
        icon: priorityIcon(menuTask.priority),
        children: priorityItems(menuTask),
      },
      { separator: true },
      {
        id: "rename",
        label: tr("projectTasks.menu.rename"),
        icon: <IconEdit size={14} />,
        onClick: () => setRenaming({ id: menuTask.id, value: menuTask.title }),
      },
      {
        id: "delete",
        label: tr("projectTasks.menu.delete"),
        icon: <IconTrash size={14} />,
        danger: true,
        onClick: () => setPendingDelete(menuTask),
      },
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
                const assignee = taskAssigneeLabel(task.assignee, tr);
                const isRenaming = renaming?.id === task.id;
                return (
                  <li
                    key={task.id}
                    className="sw-tasks__row"
                    data-testid="tasks-row"
                    data-task-key={task.key}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setMenu({ x: e.clientX, y: e.clientY, taskId: task.id, kind: "row" });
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
                      <span
                        className="sw-tasks__title"
                        title={task.title}
                        onDoubleClick={() => setRenaming({ id: task.id, value: task.title })}
                      >
                        {task.title}
                      </span>
                    )}
                    <button
                      type="button"
                      className={`sw-tasks__icon-btn sw-tasks__priority sw-tasks__priority--p${task.priority}`}
                      aria-label={tr("projectTasks.priorityAria", { key: task.key })}
                      title={tr(taskPriorityLabelKey(task.priority))}
                      onClick={(e) =>
                        setMenu({ ...anchorBelow(e), taskId: task.id, kind: "priority" })
                      }
                    >
                      {priorityIcon(task.priority)}
                    </button>
                    <span
                      className={`sw-tasks__assignee sw-tasks__assignee--${task.assignee.kind}`}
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
                        setMenu({ ...anchorBelow(e), taskId: task.id, kind: "row" })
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
