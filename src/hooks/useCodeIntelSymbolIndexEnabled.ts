import { useEffect, useState } from "react";
import {
  CODE_INTEL_SYMBOL_INDEX_CHANGE_EVENT,
  CODE_INTEL_SYMBOL_INDEX_PREF_KEY,
  loadCodeIntelSymbolIndexEnabled,
} from "@/lib/codeIntel/settingsPref";

export function useCodeIntelSymbolIndexEnabled(): boolean {
  const [enabled, setEnabled] = useState(loadCodeIntelSymbolIndexEnabled);

  useEffect(() => {
    const onChange = (event: Event) => {
      const detail = (event as CustomEvent<unknown>).detail;
      setEnabled(
        typeof detail === "boolean" ? detail : loadCodeIntelSymbolIndexEnabled(),
      );
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === CODE_INTEL_SYMBOL_INDEX_PREF_KEY) {
        setEnabled(loadCodeIntelSymbolIndexEnabled());
      }
    };
    window.addEventListener(CODE_INTEL_SYMBOL_INDEX_CHANGE_EVENT, onChange);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(CODE_INTEL_SYMBOL_INDEX_CHANGE_EVENT, onChange);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  return enabled;
}
