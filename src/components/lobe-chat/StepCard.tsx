/**
 * Agent steps at the live end of the thread — shown only while a step is
 * unfinished, never part of the transcript.
 */

import { memo, useMemo } from "react";
import type { Locale, MessageKey } from "@/i18n";
import { createT } from "@/i18n";
import { IconCheck, IconListCheck } from "@/components/icons";
import { Spinner } from "@/components/ui/spinner";
import { resolveStepCard, type StepMarker } from "@/lib/stepCard";

const STATUS_KEY: Record<StepMarker, MessageKey> = {
  pending: "chat.steps.pending",
  active: "chat.steps.inProgress",
  done: "chat.steps.completed",
  cancelled: "chat.steps.cancelled",
};

function MarkerIcon({ marker }: { marker: StepMarker }) {
  if (marker === "active") return <Spinner variant="ring" size={12} />;
  if (marker === "done") return <IconCheck size={14} stroke={1.75} />;
  return <span className="step-card__dot" />;
}

export const StepCard = memo(function StepCard({
  entries,
  closed,
  locale,
}: {
  entries: unknown[];
  /** User hard-closed this plan cycle. */
  closed: boolean;
  locale: Locale;
}) {
  const tr = useMemo(() => createT(locale), [locale]);
  const card = useMemo(
    () => resolveStepCard(entries, { userClosed: closed }),
    [entries, closed],
  );
  if (!card) return null;
  const title = tr("chat.steps.title");
  return (
    <section
      className="grok-act step-card"
      aria-label={title}
      data-testid="step-card"
    >
      <div className="grok-act__header step-card__header">
        <span className="grok-act__header-icon" aria-hidden>
          <IconListCheck size={15} stroke={1.5} />
        </span>
        <span className="grok-act__header-text">
          {title}
          {" · "}
          {tr("chat.steps.count", {
            done: String(card.completed),
            total: String(card.total),
          })}
        </span>
      </div>
      <ol className="grok-act__steps step-card__steps">
        {card.steps.map((step, idx) => (
          <li
            key={`${idx}:${step.content}`}
            className={
              "grok-act__step step-card__step" +
              (idx === card.steps.length - 1 ? " is-last" : "")
            }
            data-marker={step.marker}
          >
            <div className="grok-act__icon-col" aria-hidden>
              <span className="grok-act__icon">
                <MarkerIcon marker={step.marker} />
              </span>
            </div>
            <div className="grok-act__main">
              <span className="grok-act__label" title={step.content}>
                {step.content}
                <span className="sr-only"> {tr(STATUS_KEY[step.marker])}</span>
              </span>
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
});
