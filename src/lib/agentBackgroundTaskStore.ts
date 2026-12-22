/**
 * Process-lifetime store of long-running commands the agent moved to the
 * background (`session://background_task`).
 *
 * User-started Side Workbench shells are deliberately excluded: the header
 * entry monitors agent work only. Completed or killed tasks are removed from
 * the store so the badge and bubble reflect live agent commands.
 */

export type AgentBackgroundTask = {
  taskId: string;
  sessionId: string;
  toolCallId: string | null;
  command: string;
  cwd: string | null;
  description: string | null;
  startedAt: number | null;
};

export type AgentBackgroundTaskPayload = {
  sessionId?: string | null;
  taskId?: string | null;
  toolCallId?: string | null;
  phase?: string | null;
  command?: string | null;
  cwd?: string | null;
  description?: string | null;
  outputFile?: string | null;
  exitCode?: number | null;
  startedAt?: number | null;
  endedAt?: number | null;
  explicitlyKilled?: boolean | null;
  willWake?: boolean | null;
};

type Listener = () => void;

const tasks = new Map<string, AgentBackgroundTask>();
const listeners = new Set<Listener>();
let revision = 0;

function emit(): void {
  revision += 1;
  [...listeners].forEach((listener) => listener());
}

function cleanString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed || null;
}

export function subscribeAgentBackgroundTasks(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getAgentBackgroundTasksRevision(): number {
  return revision;
}

export function listAgentBackgroundTasks(): AgentBackgroundTask[] {
  return [...tasks.values()];
}

export function applyAgentBackgroundTask(
  payload: AgentBackgroundTaskPayload | null | undefined,
): void {
  if (!payload || typeof payload !== "object") return;
  const taskId = cleanString(payload.taskId);
  if (!taskId) return;
  const phase = cleanString(payload.phase);
  if (phase === "completed") {
    if (tasks.delete(taskId)) emit();
    return;
  }
  if (phase !== "started") return;
  const sessionId = cleanString(payload.sessionId);
  if (!sessionId) return;
  const prev = tasks.get(taskId);
  const startedAt =
    typeof payload.startedAt === "number" && Number.isFinite(payload.startedAt)
      ? payload.startedAt
      : (prev?.startedAt ?? Date.now());
  tasks.set(taskId, {
    taskId,
    sessionId,
    toolCallId:
      cleanString(payload.toolCallId) ?? prev?.toolCallId ?? null,
    command:
      cleanString(payload.command) ?? prev?.command ?? "",
    cwd: cleanString(payload.cwd) ?? prev?.cwd ?? null,
    description:
      cleanString(payload.description) ?? prev?.description ?? null,
    startedAt,
  });
  emit();
}

export function removeAgentBackgroundTask(taskId: string): void {
  const id = cleanString(taskId);
  if (!id || !tasks.delete(id)) return;
  emit();
}

/** Test-only reset; keeps module state isolated between assertions. */
export function resetAgentBackgroundTaskStoreForTests(): void {
  if (!tasks.size) return;
  tasks.clear();
  emit();
}
