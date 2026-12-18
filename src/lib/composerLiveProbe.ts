/**
 * When the composer slash/@ probe may walk the live DOM.
 * Hidden windows and transcript drag-select must not force layout unnecessarily.
 */

export function shouldProbeComposerLiveDom(opts: {
  visibilityState?: string | null;
  composerActive: boolean;
  selectionInComposer: boolean;
}): boolean {
  if (opts.visibilityState === "hidden") return false;
  return opts.composerActive || opts.selectionInComposer;
}
