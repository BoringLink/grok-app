/**
 * Plan panel file header — shortened plan file path (full on hover),
 * Copy path, and Reveal in Finder / Explorer / file manager.
 */

import { useEffect, useState } from "react";
import * as api from "@/lib/api";
import { revealInOsLabel } from "@/lib/appPlatform";
import { shortPlanPathLabel } from "@/lib/planFile";
import { Tip, PATH_TIP_MAX_W } from "@/components/ui/tooltip";
import { IconCheck, IconCopy, IconFileText, IconFolder } from "@/components/icons";
import type { MessageKey } from "@/i18n";

export function PlanFileHeader({
  path,
  displayPath,
  canReveal,
  tr,
}: {
  path: string;
  displayPath?: string | null;
  /** False when the file is gone — the file manager has nothing to select. */
  canReveal: boolean;
  tr: (key: MessageKey) => string;
}) {
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const revealLabel = revealInOsLabel(tr);
  const shown = displayPath || path;

  useEffect(() => {
    setCopied(false);
    setError(null);
  }, [path]);

  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(t);
  }, [copied]);

  const copy = () => {
    setError(null);
    void navigator.clipboard
      .writeText(path)
      .then(() => setCopied(true))
      .catch(() => setError(tr("plan.file.copyFailed")));
  };

  const reveal = () => {
    setError(null);
    void api.pathReveal(path).catch(() => setError(tr("plan.file.revealFailed")));
  };

  return (
    <div className="sw-plan__file" data-testid="plan-file-header">
      <span className="sw-plan__file-ico" aria-hidden>
        <IconFileText size={14} />
      </span>
      <Tip label={path} maxWidth={PATH_TIP_MAX_W}>
        <span
          className="sw-plan__file-path"
          aria-label={tr("plan.file.label") + ": " + path}
          data-testid="plan-file-path"
        >
          {shortPlanPathLabel(shown)}
        </span>
      </Tip>
      {error ? (
        <span className="sw-plan__file-error" role="status">
          {error}
        </span>
      ) : null}
      <div className="sw-plan__file-actions">
        <Tip label={copied ? tr("plan.file.copied") : tr("plan.file.copyPath")}>
          <button
            type="button"
            className="sw-review__icon-btn"
            aria-label={tr("plan.file.copyPath")}
            onClick={copy}
            data-testid="plan-file-copy"
          >
            {copied ? <IconCheck size={15} /> : <IconCopy size={15} />}
          </button>
        </Tip>
        <Tip label={revealLabel}>
          <button
            type="button"
            className="sw-review__icon-btn"
            aria-label={revealLabel}
            onClick={reveal}
            disabled={!canReveal}
            data-testid="plan-file-reveal"
          >
            <IconFolder size={15} />
          </button>
        </Tip>
      </div>
    </div>
  );
}
