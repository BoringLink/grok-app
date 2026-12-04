import { useEffect, useState } from "react";
import {
  CODE_INTEL_SEMANTIC_CHANGE_EVENT,
  CODE_INTEL_SEMANTIC_PREF_KEY,
  loadCodeIntelSemanticEnabled,
} from "@/lib/codeIntel/settingsPref";

export function useCodeIntelSemanticEnabled(): boolean {
  const [enabled, setEnabled] = useState(loadCodeIntelSemanticEnabled);

  useEffect(() => {
    const onChange = (event: Event) => {
      const detail = (event as CustomEvent<unknown>).detail;
      setEnabled(typeof detail === "boolean" ? detail : loadCodeIntelSemanticEnabled());
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === CODE_INTEL_SEMANTIC_PREF_KEY) {
        setEnabled(loadCodeIntelSemanticEnabled());
      }
    };
    window.addEventListener(CODE_INTEL_SEMANTIC_CHANGE_EVENT, onChange);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(CODE_INTEL_SEMANTIC_CHANGE_EVENT, onChange);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  return enabled;
}
