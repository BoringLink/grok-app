/**
 * Stable-tail split for streaming markdown — DSH-inspired incremental paint.
 *
 * While streaming, only the tail (last ~2 blocks) keeps re-parsing; the stable
 * prefix is memoized as settled markdown. Split only at a blank line outside a
 * fenced block so lists/quotes/tables spanning the cut stay intact. Falls back
 * to `{ prefix: "", tail: source }` (single render) when no safe split exists.
 */

/** True when the line opens/closes a ``` / ~~~ fence. */
function isFenceLine(line: string): boolean {
  return /^\s*(`{3,}|~{3,})/.test(line);
}

/** Find a safe split offset: blank line outside fences, tail <= maxTail. */
export function splitStableMarkdownTail(
  source: string,
  options: { maxTail?: number; minPrefix?: number } = {},
): { prefix: string; tail: string } {
  const maxTail = options.maxTail ?? 3000;
  const minPrefix = options.minPrefix ?? 1500;
  if (!source || source.length < minPrefix + 500) {
    return { prefix: "", tail: source };
  }
  const wantTailStart = Math.max(minPrefix, source.length - maxTail);
  // Single pass over line offsets: track fence state and only retain the last
  // safe blank-line cut (no line arrays / per-line fence array allocations).
  let inFence = false;
  let bestCut = -1;
  let prevBlankSafe = false;
  let prevBlankStart = -1;
  let lineStart = 0;
  while (lineStart <= source.length) {
    const nl = source.indexOf("\n", lineStart);
    const lineEnd = nl === -1 ? source.length : nl;
    const line = source.slice(lineStart, lineEnd);
    if (isFenceLine(line)) inFence = !inFence;
    // The previous line's blank-line candidate is valid only when this next
    // line is also outside a fence (matches prior fenceState[i+1] check).
    if (prevBlankSafe && !inFence && prevBlankStart >= wantTailStart) {
      bestCut = lineStart;
    }
    prevBlankSafe = false;
    if (!inFence && line.trim() === "") {
      if (nl === -1) {
        if (lineStart >= wantTailStart) bestCut = source.length;
      } else {
        prevBlankSafe = true;
        prevBlankStart = lineStart;
      }
    }
    if (nl === -1) break;
    lineStart = nl + 1;
  }
  if (bestCut < 0) return { prefix: "", tail: source };
  const cut = bestCut;
  if (cut < minPrefix || source.length - cut > maxTail + 500) {
    return { prefix: "", tail: source };
  }
  const prefix = source.slice(0, cut);
  const tail = source.slice(cut);
  if (!prefix.trim() || !tail.trim()) return { prefix: "", tail: source };
  return { prefix, tail };
}
