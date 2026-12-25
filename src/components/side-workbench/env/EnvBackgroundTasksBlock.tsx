/**
 * Running terminals block: long-running commands the agent moved to the
 * background (`session://background_task`) across chat sessions, current chat
 * first. User-started Side Workbench shells are not listed here.
 */

import { useMemo, useSyncExternalStore } from "react";
import { createT, type Locale } from "@/i18n";
import { IconClose, IconTerminal } from "@/components/icons";
import { Tip } from "@/components/ui/tooltip";
import {
  getAgentBackgroundTasksRevision,
  listAgentBackgroundTasks,
  subscribeAgentBackgroundTasks,
  type AgentBackgroundTask,
} from "@/lib/agentBackgroundTaskStore";
import { EnvBlock } from "./EnvBlock";

export type EnvBackgroundTasksBlockProps = {
  locale: Locale | string;
  /** Active chat session; its tasks are listed first. */
  currentSessionId?: string | null;
  /** Chat rows for owner labels. */
  sessions?: ReadonlyArray<{ id: string; title?: string | null }>;
  onOpenTask?: (task: AgentBackgroundTask) => void;
  onTerminateTask?: (task: AgentBackgroundTask) => void;
  onTerminateAllTasks?: (tasks: AgentBackgroundTask[]) => void;
  /** Called before jumping to the owning chat (e.g. close the dropdown). */
  onNavigate?: () => void;
};

function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function terminalCwdLabel(cwd: string | null | undefined): string {
  const raw = (cwd ?? "").trim().replace(/\\/g, "/");
  if (!raw) return "";
  const trimmed = raw.replace(/\/+$/, "");
  if (!trimmed) return raw;
  const parts = trimmed.split("/");
  return parts[parts.length - 1] || trimmed;
}

function taskLabel(task: AgentBackgroundTask, fallback: string): string {
  const description = oneLine(task.description || "");
  if (description) return description;
  const cwd = terminalCwdLabel(task.cwd);
  if (cwd) return cwd;
  const command = oneLine(task.command);
  return command || fallback;
}

function orderTasks(
  tasks: readonly AgentBackgroundTask[],
  currentSessionId: string | null,
): AgentBackgroundTask[] {
  const current = (currentSessionId ?? "").trim();
  return [...tasks].sort((a, b) => {
    const aCurrent = !!current && a.sessionId === current;
    const bCurrent = !!current && b.sessionId === current;
    if (aCurrent !== bCurrent) return aCurrent ? -1 : 1;
    const at = a.startedAt ?? Number.MAX_SAFE_INTEGER;
    const bt = b.startedAt ?? Number.MAX_SAFE_INTEGER;
    return at - bt;
  });
}

function TerminalRow({
  task,
  ownerLabel,
  tr,
  onOpen,
  onTerminate,
}: {
  task: AgentBackgroundTask;
  ownerLabel: string | null;
  tr: ReturnType<typeof createT>;
  onOpen: (task: AgentBackgroundTask) => void;
  onTerminate?: (task: AgentBackgroundTask) => void;
}) {
  const label = taskLabel(task, tr("side.terminal.title"));
  const command = oneLine(task.command);
  const meta = [ownerLabel, command || task.cwd].filter(Boolean).join(" · ");
  const terminateLabel = `${tr("side.terminals.terminate")}: ${label}`;

  return (
    <li className="sw-env-task">
      <button
        type="button"
        className="sw-env-task__main"
        data-testid={`env-task-row-${task.taskId}`}
        title={command || label}
        onClick={() => onOpen(task)}
      >
        <span className="sw-env-task__dot" aria-hidden />
        <span className="sw-env-task__text">
          <span className="sw-env-task__line">
            <span className="sw-env-task__label" title={label}>
              {label}
            </span>
            <span className="sw-env-task__status">
              {tr("side.terminals.running")}
            </span>
          </span>
          {meta ? (
            <span className="sw-env-task__meta" title={meta}>
              {meta}
            </span>
          ) : null}
        </span>
      </button>
      {onTerminate ? (
        <Tip label={tr("side.terminals.terminate")}>
          <button
            type="button"
            className="sw-env-iconbtn sw-env-iconbtn--danger"
            aria-label={terminateLabel}
            data-testid={`env-task-terminate-${task.taskId}`}
            onClick={() => onTerminate?.(task)}
          >
            <IconClose size={14} />
          </button>
        </Tip>
      ) : null}
    </li>
  );
}

export function EnvBackgroundTasksBlock({
  locale,
  currentSessionId = null,
  sessions = [],
  onOpenTask,
  onTerminateTask,
  onTerminateAllTasks,
  onNavigate,
}: EnvBackgroundTasksBlockProps) {
  const tr = useMemo(() => createT(locale as Locale), [locale]);
  const runtimeRevision = useSyncExternalStore(
    subscribeAgentBackgroundTasks,
    getAgentBackgroundTasksRevision,
    getAgentBackgroundTasksRevision,
  );
  const tasks = useMemo(
    () => orderTasks(listAgentBackgroundTasks(), currentSessionId),
    // runtimeRevision invalidates the projection when tasks start or finish.
    [currentSessionId, runtimeRevision],
  );

  const sessionTitleById = useMemo(() => {
    const map = new Map<string, string>();
    sessions.forEach((session) => {
      const title = (session.title || "").trim();
      if (title) map.set(session.id, title);
    });
    return map;
  }, [sessions]);

  if (tasks.length === 0) return null;

  const runningCount = tasks.length;
  const label = tr("side.terminals.title");
  const ownerLabelFor = (task: AgentBackgroundTask): string | null => {
    const title = sessionTitleById.get(task.sessionId);
    return title ?? tr("session.untitled");
  };
  const openTask = (task: AgentBackgroundTask) => {
    if (!onOpenTask) return;
    onNavigate?.();
    onOpenTask(task);
  };

  return (
    <EnvBlock
      title={label}
      testId="env-block-background-tasks"
      className="sw-env-block--tasks"
      icon={<IconTerminal size={14} />}
      action={
        <span
          className="sw-env-count"
          data-testid="env-background-tasks-count"
          title={tr("tasks.runningCount", { n: runningCount })}
          aria-label={tr("tasks.runningCount", { n: runningCount })}
        >
          {runningCount}
        </span>
      }
    >
      <ul className="sw-env-tasklist" aria-label={label}>
        {tasks.map((task) => (
          <TerminalRow
            key={task.taskId}
            task={task}
            ownerLabel={ownerLabelFor(task)}
            tr={tr}
            onOpen={openTask}
            onTerminate={onTerminateTask}
          />
        ))}
      </ul>
      {tasks.length > 1 && onTerminateAllTasks ? (
        <div className="sw-env-task__foot">
          <button
            type="button"
            className="sw-env-task__stopall"
            data-testid="env-task-terminate-all"
            onClick={() => onTerminateAllTasks(tasks)}
          >
            {tr("side.terminals.terminateAll")}
          </button>
        </div>
      ) : null}
    </EnvBlock>
  );
}
