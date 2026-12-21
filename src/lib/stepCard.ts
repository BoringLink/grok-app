/**
 * Agent steps (ACP `plan` entries) shown as a card at the live end of the
 * chat thread. Steps only show while unfinished and are never written into
 * the transcript.
 */

import {
  computePlanProgress,
  parsePlanEntries,
  type PlanEntryStatus,
} from "@/lib/planStatus";

export type StepMarker = "pending" | "active" | "done" | "cancelled";

export type StepCardModel = {
  steps: { content: string; marker: StepMarker }[];
  completed: number;
  total: number;
};

export function stepMarker(status: PlanEntryStatus): StepMarker {
  switch (status) {
    case "in_progress":
      return "active";
    case "completed":
      return "done";
    case "cancelled":
      return "cancelled";
    default:
      return "pending";
  }
}

/** Card model while any step is pending / in progress; otherwise null. */
export function resolveStepCard(
  entries: unknown[],
  plan: { userClosed: boolean },
): StepCardModel | null {
  if (plan.userClosed) return null;
  const parsed = parsePlanEntries(entries);
  const progress = computePlanProgress(parsed);
  if (progress.pending + progress.inProgress === 0) return null;
  return {
    steps: parsed.map((e) => ({
      content: e.content,
      marker: stepMarker(e.status),
    })),
    completed: progress.completed,
    total: progress.total,
  };
}

export function shouldShowStepCard(
  entries: unknown[],
  plan: { userClosed: boolean },
): boolean {
  return resolveStepCard(entries, plan) !== null;
}
