import { useCallback, useReducer, useRef } from "react";
import {
  back as backHistory,
  canGoBack as historyCanGoBack,
  canGoForward as historyCanGoForward,
  createNavigationHistory,
  currentLocation,
  forward as forwardHistory,
  pushLocation,
  type NavLocation,
  type NavigationHistory,
} from "@/lib/codeIntel/navigation";

type Action =
  | { type: "push"; location: NavLocation }
  | { type: "back" }
  | { type: "forward" }
  | { type: "replace"; state: NavigationHistory };

function navigationReducer(state: NavigationHistory, action: Action): NavigationHistory {
  switch (action.type) {
    case "push":
      return pushLocation(state, action.location);
    case "back":
      return backHistory(state);
    case "forward":
      return forwardHistory(state);
    case "replace":
      return action.state;
  }
}

export function useCodeIntelNavigation(
  openAbsoluteFile: (
    path: string,
    title?: string,
    opts?: { line?: number | null; column?: number | null },
  ) => void | Promise<void>,
) {
  const [history, dispatch] = useReducer(navigationReducer, undefined, createNavigationHistory);
  const historyRef = useRef(history);
  historyRef.current = history;

  const apply = useCallback((action: Action) => {
    const next = navigationReducer(historyRef.current, action);
    if (next === historyRef.current) return next;
    historyRef.current = next;
    dispatch({ type: "replace", state: next });
    return next;
  }, []);

  const push = useCallback(
    (location: NavLocation, from?: NavLocation | null) => {
      if (from) apply({ type: "push", location: from });
      const next = apply({ type: "push", location });
      const target = currentLocation(next);
      if (target) void openAbsoluteFile(target.path, undefined, {
        line: target.line,
        column: target.column,
      });
    },
    [apply, openAbsoluteFile],
  );

  const back = useCallback(() => {
    const next = apply({ type: "back" });
    const target = currentLocation(next);
    if (target) void openAbsoluteFile(target.path, undefined, {
      line: target.line,
      column: target.column,
    });
  }, [apply, openAbsoluteFile]);

  const forward = useCallback(() => {
    const next = apply({ type: "forward" });
    const target = currentLocation(next);
    if (target) void openAbsoluteFile(target.path, undefined, {
      line: target.line,
      column: target.column,
    });
  }, [apply, openAbsoluteFile]);

  return {
    push,
    back,
    forward,
    canGoBack: historyCanGoBack(history),
    canGoForward: historyCanGoForward(history),
    current: currentLocation(history),
  };
}
