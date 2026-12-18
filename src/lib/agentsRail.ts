/**
 * Agents rail — empty-state helper for the agent tasks panel.
 *
 * Empty-state kinds distinguish no tasks vs filter empty vs idle session hint.
 */

/** Empty-state kinds when the rail has nothing to list. */
export type AgentsRailEmptyKind = "no_tasks" | "filter_empty" | "idle_hint";

export type AgentsRailEmptyPresentation = {
  kind: AgentsRailEmptyKind;
  /** Primary title i18n key. */
  titleKey: string;
  /** Optional hint i18n key. */
  hintKey: string | null;
  /** Offer clear-filters CTA (filter_empty only). */
  showClearFilters: boolean;
};

export type AgentsRailEmptyInput = {
  /** True when any task rows would render (post-filter). */
  hasTasks: boolean;
  /** Status chip or free-text filter is narrowing the list. */
  filterActive: boolean;
  /** Current session is streaming / connecting / awaiting permission. */
  sessionBusy: boolean;
};

/**
 * Resolve empty-state presentation for Resources → Agents.
 * Returns `null` when task rows should render.
 *
 * Priority:
 * 1. hasTasks → null
 * 2. filterActive → filter_empty
 * 3. sessionBusy → no_tasks (busy but no tool rows yet)
 * 4. else → idle_hint (session idle)
 */
export function resolveAgentsRailEmptyState(
  opts: AgentsRailEmptyInput,
): AgentsRailEmptyPresentation | null {
  if (opts.hasTasks) return null;

  if (opts.filterActive) {
    return {
      kind: "filter_empty",
      titleKey: "agentsRail.filterEmpty",
      hintKey: "agentsRail.filterEmptyHint",
      showClearFilters: true,
    };
  }

  if (opts.sessionBusy) {
    return {
      kind: "no_tasks",
      titleKey: "agentsRail.noTasks",
      hintKey: "agentsRail.busyHint",
      showClearFilters: false,
    };
  }

  return {
    kind: "idle_hint",
    titleKey: "agentsRail.noTasks",
    hintKey: "agentsRail.idleHint",
    showClearFilters: false,
  };
}
