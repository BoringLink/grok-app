import { useSyncExternalStore } from "react";
import {
  getThinkingExpandPrefSnapshot,
  isThinkingHidden,
  subscribeThinkingExpandPref,
  type ThinkingExpandPref,
} from "@/lib/thinkingPref";

/** Reactive Thinking-blocks preference (re-renders on save / cross-window sync). */
function useThinkingExpandPref(): ThinkingExpandPref {
  return useSyncExternalStore(
    subscribeThinkingExpandPref,
    getThinkingExpandPrefSnapshot,
    () => "auto-collapse",
  );
}

/** True when Thinking blocks are hidden (no live, history, or placeholder UI). */
export function useThinkingHidden(): boolean {
  return isThinkingHidden(useThinkingExpandPref());
}
