/** Composer draft measurement helpers (pure). */

/** Character count using Unicode code points (not UTF-16 code units). */
export function countDraftChars(text: string): number {
  if (!text) return 0;
  return [...text].length;
}
