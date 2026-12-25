import { useSyncExternalStore } from "react";
import {
  getTerminalDockState,
  subscribeTerminalDock,
} from "@/lib/terminalDockStore";
import type { TerminalDockState } from "@/lib/terminalDock";

/** Subscribe to the shared bottom-terminal dock snapshot. */
export function useTerminalDock(): TerminalDockState {
  return useSyncExternalStore(
    subscribeTerminalDock,
    getTerminalDockState,
    getTerminalDockState,
  );
}
