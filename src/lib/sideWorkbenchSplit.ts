/**
 * Dynamic split layout ratio for the Side Workbench panes.
 * Pure model + localStorage helpers; React wiring lives in SideWorkbench.
 */

export const SIDE_SPLIT_RATIO_DEFAULT = 0.5;
export const SIDE_SPLIT_RATIO_MIN = 0.28;
export const SIDE_SPLIT_RATIO_MAX = 0.72;
export const SIDE_SPLIT_RATIO_STORAGE_KEY = "grok.sideWorkbench.splitRatio";

export interface SideSplitStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function clampSideSplitRatio(raw: number): number {
  const n = Number.isFinite(raw) ? raw : SIDE_SPLIT_RATIO_DEFAULT;
  return Math.min(SIDE_SPLIT_RATIO_MAX, Math.max(SIDE_SPLIT_RATIO_MIN, n));
}

/** Ratio from a pointer x inside the content box; falls back to 0.5 on 0 width. */
export function sideSplitRatioFromPointer(
  clientX: number,
  left: number,
  width: number,
): number {
  if (!Number.isFinite(width) || width <= 0) return SIDE_SPLIT_RATIO_DEFAULT;
  return clampSideSplitRatio((clientX - left) / width);
}

export function loadSideSplitRatio(
  storage?: SideSplitStorage | null,
): number {
  if (!storage) return SIDE_SPLIT_RATIO_DEFAULT;
  try {
    const raw = storage.getItem(SIDE_SPLIT_RATIO_STORAGE_KEY);
    if (raw == null || raw === "") return SIDE_SPLIT_RATIO_DEFAULT;
    return clampSideSplitRatio(Number(raw));
  } catch {
    return SIDE_SPLIT_RATIO_DEFAULT;
  }
}

export function saveSideSplitRatio(
  ratio: number,
  storage?: SideSplitStorage | null,
): void {
  if (!storage) return;
  try {
    storage.setItem(
      SIDE_SPLIT_RATIO_STORAGE_KEY,
      String(clampSideSplitRatio(ratio)),
    );
  } catch {
    /* ignore quota / private mode */
  }
}
