/**
 * Land / cleanup badges of one task (Landed, Not landed, Worktree kept,
 * Cleanup failed). A badge whose worktree is still held by a session opens
 * that session.
 */

import type { MessageKey } from "@/i18n";
import { taskLandBadges, type ProjectTask } from "@/lib/projectTasks";

export function TaskLandBadges({
  task,
  tr,
  onOpenSession,
}: {
  task: ProjectTask;
  tr: (key: MessageKey, vars?: Record<string, string>) => string;
  onOpenSession: (sessionId: string) => void;
}) {
  return (
    <>
      {taskLandBadges(task, tr).map((badge) => {
        const className = `sw-tasks__badge sw-tasks__badge--${badge.kind}`;
        const sessionId = badge.sessionId;
        return sessionId ? (
          <button
            key={badge.kind}
            type="button"
            className={className}
            title={badge.title}
            data-testid={`tasks-badge-${badge.kind}`}
            onClick={() => onOpenSession(sessionId)}
          >
            {badge.label}
          </button>
        ) : (
          <span
            key={badge.kind}
            className={className}
            title={badge.title}
            data-testid={`tasks-badge-${badge.kind}`}
          >
            {badge.label}
          </span>
        );
      })}
    </>
  );
}
