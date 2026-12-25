/**
 * Draggable divider between the two dynamic Side Workbench panes.
 * Pointer drag updates the ratio live; release persists it. Keyboard arrows
 * nudge by 4%, and double-click restores the even split.
 */

import {
  useCallback,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { createT, type Locale } from "@/i18n";
import {
  SIDE_SPLIT_RATIO_DEFAULT,
  SIDE_SPLIT_RATIO_MAX,
  SIDE_SPLIT_RATIO_MIN,
  clampSideSplitRatio,
  sideSplitRatioFromPointer,
} from "@/lib/sideWorkbenchSplit";

export type SideSplitResizerProps = {
  locale: Locale | string;
  ratio: number;
  onChange: (ratio: number) => void;
  onCommit: (ratio: number) => void;
};

export function SideSplitResizer({
  locale,
  ratio,
  onChange,
  onCommit,
}: SideSplitResizerProps) {
  const tr = useMemo(() => createT(locale as Locale), [locale]);
  const dragRef = useRef<{ last: number } | null>(null);
  const [resizing, setResizing] = useState(false);

  const ratioAt = useCallback((clientX: number, el: HTMLElement): number => {
    const box = el.parentElement;
    if (!box) return SIDE_SPLIT_RATIO_DEFAULT;
    const rect = box.getBoundingClientRect();
    return sideSplitRatioFromPointer(clientX, rect.left, rect.width);
  }, []);

  const onPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      e.preventDefault();
      const next = ratioAt(e.clientX, e.currentTarget);
      dragRef.current = { last: next };
      setResizing(true);
      onChange(next);
      e.currentTarget.setPointerCapture?.(e.pointerId);
    },
    [onChange, ratioAt],
  );

  const onPointerMove = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (!dragRef.current) return;
      const next = ratioAt(e.clientX, e.currentTarget);
      dragRef.current.last = next;
      onChange(next);
    },
    [onChange, ratioAt],
  );

  const endDrag = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current;
      if (!drag) return;
      dragRef.current = null;
      setResizing(false);
      if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
        e.currentTarget.releasePointerCapture?.(e.pointerId);
      }
      onCommit(drag.last);
    },
    [onCommit],
  );

  const onKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLDivElement>) => {
      const step = 0.04;
      let next: number | null = null;
      if (e.key === "ArrowLeft") next = clampSideSplitRatio(ratio - step);
      else if (e.key === "ArrowRight") next = clampSideSplitRatio(ratio + step);
      else if (e.key === "Home") next = SIDE_SPLIT_RATIO_MIN;
      else if (e.key === "End") next = SIDE_SPLIT_RATIO_MAX;
      else if (e.key === "Enter") next = SIDE_SPLIT_RATIO_DEFAULT;
      if (next == null) return;
      e.preventDefault();
      onChange(next);
      onCommit(next);
    },
    [onChange, onCommit, ratio],
  );

  const onDoubleClick = useCallback(() => {
    onChange(SIDE_SPLIT_RATIO_DEFAULT);
    onCommit(SIDE_SPLIT_RATIO_DEFAULT);
  }, [onChange, onCommit]);

  const percent = Math.round(ratio * 100);
  return (
    <div
      className={"sw__split-resizer" + (resizing ? " is-resizing" : "")}
      role="separator"
      tabIndex={0}
      aria-orientation="vertical"
      aria-label={tr("side.split.resize")}
      aria-valuemin={Math.round(SIDE_SPLIT_RATIO_MIN * 100)}
      aria-valuemax={Math.round(SIDE_SPLIT_RATIO_MAX * 100)}
      aria-valuenow={percent}
      data-testid="side-split-resizer"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onKeyDown={onKeyDown}
      onDoubleClick={onDoubleClick}
    />
  );
}
