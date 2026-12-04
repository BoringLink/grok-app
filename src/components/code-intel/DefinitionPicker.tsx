import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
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
  tr: (key: MessageKey) => string;
  onSelect: (location: CodeIntelLocation) => void;
  onClose: () => void;
};

export function DefinitionPicker({
  open,
  title,
  locations,
  kinds = [],
  source,
  confidence,
  tr,
  onSelect,
  onClose,
}: DefinitionPickerProps): ReactNode {
  const heading = title ?? tr("codeIntel.pickerTitle");
  const [activeIndex, setActiveIndex] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (open) setActiveIndex(0);
  }, [open, locations]);

  useEffect(() => {
    if (!open) return;
    listRef.current?.querySelector<HTMLButtonElement>(`[data-picker-index="${activeIndex}"]`)?.focus();
  }, [activeIndex, open]);

  const selectActive = () => {
    const location = locations[activeIndex];
    if (location) onSelect(location);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      const direction = event.key === "ArrowDown" ? 1 : -1;
      setActiveIndex((index) => (index + direction + locations.length) % locations.length);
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
      {locations.length ? (
        <div
          ref={listRef}
          className="code-intel-picker"
          role="listbox"
          aria-label={heading}
          onKeyDown={onKeyDown}
        >
          {locations.map((location, index) => {
            const kind = kinds[index] || tr("codeIntel.kindDefinition");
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
                key={`${location.path}:${location.line}:${location.column}:${index}`}
                type="button"
                role="option"
                aria-selected={activeIndex === index}
                data-picker-index={index}
                className="code-intel-picker__item"
                onFocus={() => setActiveIndex(index)}
                onMouseMove={() => setActiveIndex(index)}
                onClick={() => onSelect(location)}
              >
                <span className="code-intel-picker__path">{`${location.path}:${location.line}`}</span>
                {details ? <span className="code-intel-picker__details">{details}</span> : null}
              </button>
            );
          })}
        </div>
      ) : (
        <div className="code-intel-picker__empty" role="status">
          {tr("codeIntel.pickerEmpty")}
        </div>
      )}
    </GlassModal>
  );
}
