import { useMemo } from "react";
import { createT, type Locale } from "@/i18n";
import { insertBrowserElementChip } from "@/lib/sideBrowser/elementChip";
import { browserElementSize } from "@/lib/sideBrowser/picker";
import type { BrowserElementDescriptor } from "@/lib/sideBrowser/types";

export type BrowserElementPanelProps = {
  locale: Locale | string;
  descriptor: BrowserElementDescriptor | null;
  onNotice: (message: string) => void;
};

export function BrowserElementPanel({
  locale,
  descriptor,
  onNotice,
}: BrowserElementPanelProps) {
  const tr = useMemo(() => createT(locale as Locale), [locale]);

  const addElement = () => {
    if (!descriptor) return;
    try {
      const result = insertBrowserElementChip(descriptor);
      onNotice(
        tr(
          result.inserted === "chip"
            ? "side.browser.elementAddedChip"
            : "side.browser.elementAddedText",
        ),
      );
    } catch (error) {
      onNotice(String(error));
    }
  };

  return (
    <section
      className="sw-browser-panel"
      data-testid="side-browser-element-panel"
    >
      {descriptor ? (
        <div className="sw-browser-panel__selection">
          <strong>{descriptor.componentName}</strong>
          <code title={descriptor.cssPath}>{descriptor.cssPath}</code>
          <span>{browserElementSize(descriptor)}</span>
          {descriptor.text ? <p>{descriptor.text}</p> : null}
          <button
            type="button"
            className="btn btn--solid btn--sm"
            onClick={addElement}
          >
            {tr("side.browser.elementAdd")}
          </button>
        </div>
      ) : (
        <p>{tr("side.browser.pickerHint")}</p>
      )}
    </section>
  );
}
