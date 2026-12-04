export const CODE_INTEL_SYMBOL_INDEX_PREF_KEY = "grok.codeIntel.symbolIndexEnabled";

export function loadCodeIntelSymbolIndexEnabled(
  storage?: Pick<Storage, "getItem">,
): boolean {
  const target = storage ?? (typeof localStorage === "undefined" ? null : localStorage);
  if (!target) return true;

  try {
    const value = target.getItem(CODE_INTEL_SYMBOL_INDEX_PREF_KEY);
    return value === "0" || value === "false" || value === "off" ? false : true;
  } catch {
    return true;
  }
}

export function saveCodeIntelSymbolIndexEnabled(
  enabled: boolean,
  storage?: Pick<Storage, "setItem">,
): void {
  const target = storage ?? (typeof localStorage === "undefined" ? null : localStorage);
  if (!target) return;

  try {
    target.setItem(CODE_INTEL_SYMBOL_INDEX_PREF_KEY, enabled ? "1" : "0");
  } catch {
    // 隐私浏览模式可能禁止 localStorage 写入。
  }
}
