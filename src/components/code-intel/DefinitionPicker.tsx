import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { GlassModal } from "@/components/GlassModal";
import type { MessageKey } from "@/i18n";
import type { CodeIntelConfidence, CodeIntelLocation, CodeIntelSource } from "@/lib/codeIntel/types";

export type DefinitionPickerProps = {
  open: boolean;
  /** Heading override for references / outline pickers. */
  title?: string;
  locations: readonly CodeIntelLocation[];
  kinds?: readonly (string | null | undefined)[];
  source?: CodeIntelSource;
  confidence?: CodeIntelConfidence;
  labels?: readonly (string | null | undefined)[];
  searchQuery?: string;
  searchPlaceholder?: string;
  onSearchQueryChange?: (query: string) => void;
  searching?: boolean;
  searchError?: MessageKey;
  notice?: string;
  truncated?: boolean;
  truncatedMessage?: MessageKey;
  groupByFile?: boolean;
  emptyMessage?: string;
  tr: (key: MessageKey) => string;
  onSelect: (location: CodeIntelLocation) => void;
  onClose: () => void;
};

type PickerCandidate = {
  location: CodeIntelLocation;
  sourceIndex: number;
  pickerIndex: number;
};

type PickerGroup = {
  path: string;
  candidates: PickerCandidate[];
};

export function DefinitionPicker({
  open,
  title,
  locations,
  kinds = [],
  source,
  confidence,
  labels = [],
  searchQuery = "",
  searchPlaceholder,
  onSearchQueryChange,
  searching = false,
  searchError,
  notice,
  truncated = false,
  truncatedMessage,
  groupByFile = false,
  emptyMessage,
  tr,
  onSelect,
  onClose,
}: DefinitionPickerProps): ReactNode {
  const heading = title ?? tr("codeIntel.pickerTitle");
  const [activeIndex, setActiveIndex] = useState(onSearchQueryChange ? -1 : 0);
  const listRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const searchFocused = useRef(false);
  const groups = useMemo<PickerGroup[]>(() => {
    const grouped = new Map<string, PickerCandidate[]>();
    locations.forEach((location, sourceIndex) => {
      const path = groupByFile ? location.path : "";
      const candidates = grouped.get(path) ?? [];
      candidates.push({ location, sourceIndex, pickerIndex: 0 });
      grouped.set(path, candidates);
    });
    let pickerIndex = 0;
    return [...grouped.entries()].map(([path, candidates]) => ({
      path,
      candidates: candidates.map((candidate) => ({
        ...candidate,
        pickerIndex: pickerIndex++,
      })),
    }));
  }, [groupByFile, locations]);
  const candidates = useMemo(
    () => groups.flatMap((group) => group.candidates),
    [groups],
  );

  useEffect(() => {
    if (!open) {
      searchFocused.current = false;
      return;
    }
    setActiveIndex(onSearchQueryChange ? -1 : 0);
  }, [onSearchQueryChange, open]);

  useEffect(() => {
    if (!open) return;
    if (onSearchQueryChange && activeIndex < 0) {
      searchRef.current?.focus();
      if (!searchFocused.current) {
        searchRef.current?.select();
        searchFocused.current = true;
      }
      return;
    }
    if (activeIndex >= 0) {
      listRef.current
        ?.querySelector<HTMLButtonElement>(`[data-picker-index="${activeIndex}"]`)
        ?.focus();
    }
  }, [activeIndex, onSearchQueryChange, open]);

  useEffect(() => {
    if (open) setActiveIndex(onSearchQueryChange ? -1 : 0);
  }, [groupByFile, locations, onSearchQueryChange, open]);

  const selectActive = () => {
    const location = candidates[activeIndex]?.location ?? candidates[0]?.location;
    if (location) onSelect(location);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!candidates.length) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      const direction = event.key === "ArrowDown" ? 1 : -1;
      const next = activeIndex < 0
        ? direction === 1 ? 0 : candidates.length - 1
        : (activeIndex + direction + candidates.length) % candidates.length;
      setActiveIndex(next);
      listRef.current
        ?.querySelector<HTMLButtonElement>(`[data-picker-index="${next}"]`)
        ?.focus();
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      selectActive();
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }
  };

  const onSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (!candidates.length) return;
      event.preventDefault();
      const index = event.key === "ArrowDown" ? 0 : candidates.length - 1;
      setActiveIndex(index);
      listRef.current
        ?.querySelector<HTMLButtonElement>(`[data-picker-index="${index}"]`)
        ?.focus();
    } else if (event.key === "Enter" && candidates.length) {
      event.preventDefault();
      selectActive();
    }
  };

  const renderCandidate = (candidate: PickerCandidate) => {
    const { location, sourceIndex, pickerIndex } = candidate;
    const kind = kinds[sourceIndex] || tr("codeIntel.kindDefinition");
    const locationSource = location.source ?? source;
    const sourceLabel =
      locationSource === "lsp"
        ? tr("codeIntel.sourceLsp")
        : locationSource === "index"
          ? tr("codeIntel.sourceIndex")
          : null;
    const confidenceLabel = confidence
      ? tr(`codeIntel.confidence${confidence[0].toUpperCase()}${confidence.slice(1).replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase())}` as MessageKey)
      : null;
    const details = [kind, sourceLabel, confidenceLabel].filter(Boolean).join(" · ");
    return (
      <button
        key={`${location.path}:${location.line}:${location.column}:${pickerIndex}`}
        type="button"
        role="option"
        aria-selected={activeIndex === pickerIndex}
        data-picker-index={pickerIndex}
        className="code-intel-picker__item"
        onFocus={() => setActiveIndex(pickerIndex)}
        onMouseMove={() => setActiveIndex(pickerIndex)}
        onClick={() => onSelect(location)}
      >
        {labels[sourceIndex] ? (
          <span className="code-intel-picker__symbol">{labels[sourceIndex]}</span>
        ) : null}
        <span className="code-intel-picker__path">
          {groupByFile ? `:${location.line}` : `${location.path}:${location.line}`}
        </span>
        {details ? <span className="code-intel-picker__details">{details}</span> : null}
      </button>
    );
  };

  return (
    <GlassModal
      open={open}
      onClose={onClose}
      title={heading}
      closeLabel={tr("window.close")}
      size="md"
      wrapBody
      bodyClassName="code-intel-picker__body"
      className="code-intel-picker-modal"
    >
      {onSearchQueryChange ? (
        <input
          ref={searchRef}
          className="code-intel-picker__search"
          type="text"
          maxLength={200}
          value={searchQuery}
          placeholder={searchPlaceholder ?? tr("codeIntel.workspaceSymbolsSearch")}
          aria-label={searchPlaceholder ?? tr("codeIntel.workspaceSymbolsSearch")}
          onChange={(event) => onSearchQueryChange(event.currentTarget.value)}
          onKeyDown={onSearchKeyDown}
        />
      ) : null}
      {notice ? <p role="status">{notice}</p> : null}
      {searching ? <p role="status">{tr("resources.loading")}</p> : null}
      {searchError ? <p role="alert">{tr(searchError)}</p> : null}
      {truncated ? (
        <p role="status">
          {tr(truncatedMessage ?? "codeIntel.workspaceSymbolsTruncated")}
        </p>
      ) : null}
      {locations.length ? (
        <div
          ref={listRef}
          className="code-intel-picker"
          role="listbox"
          aria-label={heading}
          onKeyDown={onKeyDown}
        >
          {groups.map((group) =>
            groupByFile ? (
              <div
                key={group.path}
                className="code-intel-picker__group"
                role="group"
                aria-label={group.path}
              >
                <div className="code-intel-picker__group-title">{group.path}</div>
                {group.candidates.map(renderCandidate)}
              </div>
            ) : (
              group.candidates.map(renderCandidate)
            ),
          )}
        </div>
      ) : searching || searchError ? null : (
        <div className="code-intel-picker__empty" role="status">
          {emptyMessage ?? tr("codeIntel.pickerEmpty")}
        </div>
      )}
    </GlassModal>
  );
}
