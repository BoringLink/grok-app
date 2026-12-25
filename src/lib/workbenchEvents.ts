/**
 * Cross-pane workbench verbs: the env panel and chrome rows sit outside the
 * composer column, so small window events / hash links connect them without
 * adding state to the App shell.
 */

/** Env panel "Commit or push" row → composer opens the in-app ship modal. */
export const OPEN_SHIP_FLOW_EVENT = "grok:open-ship-flow";

export function requestOpenShipFlow(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(OPEN_SHIP_FLOW_EVENT));
}
