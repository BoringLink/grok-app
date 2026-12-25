/**
 * Session / workspace block: changes (review jump), local folder, branch and
 * commit/push rows. Git snapshot values are supplied by the panel shell.
 */

import type { ReactNode } from "react";
import { createT } from "@/i18n";
import {
  IconChevronDown,
  IconCopy,
  IconDeviceDesktop,
  IconFileDiff,
  IconGitBranch,
  IconGitCommit,
} from "@/components/icons";
import { envReviewJumpEnabled } from "@/lib/sideWorkbench";
import type { EnvInfoJump } from "./types";

export type EnvOverviewBlockProps = {
  tr: ReturnType<typeof createT>;
  localLabel: string;
  projectPath: string | null;
  branchLabel: string;
  branchName?: string;
  changesRight: ReactNode;
  gitReady: boolean;
  onJump?: (jump: EnvInfoJump) => void;
};

export function EnvOverviewBlock({
  tr,
  localLabel,
  projectPath,
  branchLabel,
  branchName = "",
  changesRight,
  gitReady,
  onJump,
}: EnvOverviewBlockProps) {
  const chevron = (
    <IconChevronDown size={14} className="sw-env-menu__chev" aria-hidden />
  );

  const row = (
    key: string,
    icon: ReactNode,
    label: string,
    right: ReactNode,
    jump: EnvInfoJump | null,
    enabled: boolean,
  ) => (
    <button
      key={key}
      type="button"
      className="sw-env-menu__row"
      disabled={!enabled || !jump}
      data-testid={`env-row-${key}`}
      onClick={() => {
        if (!jump || !enabled) return;
        onJump?.(jump);
      }}
    >
      <span className="sw-env-menu__icon" aria-hidden>
        {icon}
      </span>
      <span className="sw-env-menu__label" title={label}>
        {label}
      </span>
      <span className="sw-env-menu__right">{right}</span>
    </button>
  );

  return (
    <div className="sw-env-overview" data-testid="env-block-overview">
      {row(
        "changes",
        <IconFileDiff size={16} />,
        tr("side.env.changes"),
        changesRight,
        envReviewJumpEnabled(gitReady) ? { type: "review" } : null,
        envReviewJumpEnabled(gitReady),
      )}
      {row(
        "local",
        <IconDeviceDesktop size={16} />,
        tr("side.env.local"),
        <>
          {localLabel ? (
            <span
              className="sw-env-menu__right-text"
              title={projectPath || localLabel}
              data-testid="env-local-name"
            >
              {localLabel}
            </span>
          ) : null}
          {chevron}
        </>,
        { type: "local" },
        true,
      )}
      {row(
        "branch",
        <IconGitBranch size={16} />,
        branchLabel,
        <span title={tr("side.env.branchCopied")}>
          <IconCopy size={14} className="sw-env-menu__chev" aria-hidden />
        </span>,
        gitReady && branchName
          ? { type: "branch", branch: branchName }
          : null,
        gitReady && !!branchName,
      )}
      {row(
        "push",
        <IconGitCommit size={16} />,
        tr("side.env.push"),
        null,
        gitReady ? { type: "push" } : null,
        gitReady,
      )}
    </div>
  );
}
