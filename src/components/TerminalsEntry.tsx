/**
 * Title-header entry for long-running commands the agent moved to the
 * background.
 *
 * Only agent-started tasks reported by the CLI (`session://background_task`)
 * are listed; shells the user opened in the Side Workbench are not counted.
 * Users can jump back to the owning chat or terminate a single task / all tasks.
 */

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";
import { IconClose, IconTerminal } from "@/components/icons";
import { Tip } from "@/components/ui/tooltip";
import { createT, type Locale } from "@/i18n";
import {
  getAgentBackgroundTasksRevision,
  listAgentBackgroundTasks,
  subscribeAgentBackgroundTasks,
  type AgentBackgroundTask,
} from "@/lib/agentBackgroundTaskStore";
import { useFloatingMenu } from "@/lib/floatingMenu";
import { useOpenPresence } from "@/lib/openPresence";

export type TerminalsEntryProps = {
  locale: Locale;
  /** Active chat session; its tasks are listed first. */
  currentSessionId: string | null;
  /** Chat rows for owner labels. */
  sessions: ReadonlyArray<{ id: string; title?: string | null }>;
  onOpenTask: (task: AgentBackgroundTask) => void;
  onTerminateTask: (task: AgentBackgroundTask) => void;
  onTerminateAllTasks: (tasks: AgentBackgroundTask[]) => void;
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
  onTerminate: (task: AgentBackgroundTask) => void;
}) {
  const label = taskLabel(task, tr("side.terminal.title"));
  const command = oneLine(task.command);
  const meta = [ownerLabel, command || task.cwd].filter(Boolean).join(" · ");
  const terminateLabel = `${tr("side.terminals.terminate")}: ${label}`;

  return (
    <li className="terminals-menu__item">
      <button
        type="button"
        className="terminals-menu__main"
        data-testid={`terminals-row-${task.taskId}`}
        title={command || label}
        onClick={() => onOpen(task)}
      >
        <span
          className="terminals-menu__dot terminals-menu__dot--running"
          aria-hidden
        />
        <span className="terminals-menu__text">
          <span className="terminals-menu__line">
            <span className="terminals-menu__label" title={label}>
              {label}
            </span>
            <span className="terminals-menu__status">
              {tr("side.terminals.running")}
            </span>
          </span>
          {meta ? (
            <span className="terminals-menu__meta" title={meta}>
              {meta}
            </span>
          ) : null}
        </span>
      </button>
      <Tip label={tr("side.terminals.terminate")}>
        <button
          type="button"
          className="terminals-menu__stop"
          aria-label={terminateLabel}
          data-testid={`terminals-terminate-${task.taskId}`}
          onClick={() => onTerminate(task)}
        >
          <IconClose size={14} />
        </button>
      </Tip>
    </li>
  );
}

export function TerminalsEntry({
  locale,
  currentSessionId,
  sessions,
  onOpenTask,
  onTerminateTask,
  onTerminateAllTasks,
}: TerminalsEntryProps) {
  const tr = useMemo(() => createT(locale), [locale]);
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
  const runningCount = tasks.length;
  const hasRows = tasks.length > 0;

  const [opened, setOpened] = useState(false);
  useEffect(() => {
    if (!hasRows) setOpened(false);
  }, [hasRows]);
  const isOpen = opened && hasRows;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const presence = useOpenPresence(isOpen);
  const { pos, style, settled } = useFloatingMenu({
    open: presence.mounted,
    triggerRef,
    panelRef,
    onClose: () => setOpened(false),
    placement: "down",
    align: "end",
    minWidth: 300,
    estHeight: 280,
  });
  const entered = presence.entered && settled;
  const sessionTitleById = useMemo(() => {
    const map = new Map<string, string>();
    sessions.forEach((session) => {
      const title = (session.title || "").trim();
      if (title) map.set(session.id, title);
    });
    return map;
  }, [sessions]);

  if (!hasRows) return null;

  const label = tr("side.terminals.title");
  const fullLabel =
    runningCount > 0
      ? `${label} · ${tr("tasks.runningCount", { n: runningCount })}`
      : label;

  const ownerLabelFor = (task: AgentBackgroundTask): string | null => {
    const title = sessionTitleById.get(task.sessionId);
    return title ?? tr("session.untitled");
  };

  const panel = (
    <div
      ref={panelRef}
      className={
        "terminals-menu menu-panel context-menu" + (entered ? " is-open" : "")
      }
      style={style}
      role="dialog"
      aria-label={label}
      data-testid="terminals-menu"
    >
      <div className="terminals-menu__head">
        <span className="terminals-menu__title">{label}</span>
        {runningCount > 0 ? (
          <span className="terminals-menu__count">
            {tr("tasks.runningCount", { n: runningCount })}
          </span>
        ) : null}
      </div>
      <ul className="terminals-menu__list">
        {tasks.map((task) => (
          <TerminalRow
            key={task.taskId}
            task={task}
            ownerLabel={ownerLabelFor(task)}
            tr={tr}
            onOpen={(picked) => {
              onOpenTask(picked);
              setOpened(false);
            }}
            onTerminate={onTerminateTask}
          />
        ))}
      </ul>
      {tasks.length > 1 ? (
        <div className="terminals-menu__foot">
          <button
            type="button"
            className="terminals-menu__stop-all"
            data-testid="terminals-terminate-all"
            onClick={() => {
              onTerminateAllTasks(tasks);
              setOpened(false);
            }}
          >
            {tr("side.terminals.terminateAll")}
          </button>
        </div>
      ) : null}
    </div>
  );

  return (
    <>
      <Tip label={fullLabel}>
        <button
          ref={triggerRef}
          type="button"
          className={"chrome-btn terminals-entry" + (isOpen ? " is-on" : "")}
          aria-label={fullLabel}
          aria-expanded={isOpen}
          data-testid="terminals-entry"
          onClick={() => setOpened((current) => !current)}
        >
          <IconTerminal size={16} />
          {runningCount > 0 ? (
            <span
              className="terminals-entry__badge"
              data-testid="terminals-badge"
            >
              {runningCount > 99 ? "99+" : runningCount}
            </span>
          ) : null}
        </button>
      </Tip>
      {presence.mounted && pos ? createPortal(panel, document.body) : null}
    </>
  );
}
