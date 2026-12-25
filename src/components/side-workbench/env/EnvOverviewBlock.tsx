/**
 * Session / workspace block: changes (review jump), computer selector (Local /
 * SSH hosts), branch and commit/push rows. Git snapshot values are supplied by
 * the panel shell; SSH projects show remote context without local git probes.
 */

import type { ReactNode, RefObject } from "react";
import type { createT } from "@/i18n";
import {
  IconCopy,
  IconFileDiff,
  IconGitBranch,
  IconGitCommit,
} from "@/components/icons";
import { envReviewJumpEnabled } from "@/lib/sideWorkbench";
import type { useEnvComputers } from "./useEnvComputers";
import { EnvComputerSelector } from "./EnvComputerSelector";
import type { EnvInfoJump } from "./types";

export type EnvOverviewBlockProps = {
  tr: ReturnType<typeof createT>;
  localLabel: string;
  projectPath: string | null;
  sshAlias?: string | null;
  branchLabel: string;
  branchName?: string;
  changesRight: ReactNode;
  gitReady: boolean;
  onJump?: (jump: EnvInfoJump) => void;
  computers: ReturnType<typeof useEnvComputers>;
  envPanelRef: RefObject<HTMLDivElement | null>;
  panelActive: boolean;
  onClosePanel: () => void;
};

export function EnvOverviewBlock({
  tr,
  localLabel,
  projectPath,
  sshAlias = null,
  branchLabel,
  branchName = "",
  changesRight,
  gitReady,
  onJump,
  computers,
  envPanelRef,
  panelActive,
  onClosePanel,
}: EnvOverviewBlockProps) {
  const cleanAlias = (sshAlias || "").trim();
  const isRemote = !!cleanAlias;

  const row = (
    key: string,
    icon: ReactNode,
    label: string,
    right: ReactNode,
    jump: EnvInfoJump | null,
    enabled: boolean,
    title?: string,
  ) => (
    <button
      key={key}
      type="button"
      className="sw-env-menu__row"
      disabled={!enabled || !jump}
      title={title}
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

  const remoteBranchLabel = branchName || tr("side.env.computerRemoteBranch");

  return (
    <div className="sw-env-overview" data-testid="env-block-overview">
      {row(
        "changes",
        <IconFileDiff size={16} />,
        tr("side.env.changes"),
        changesRight,
        envReviewJumpEnabled(gitReady) && !isRemote ? { type: "review" } : null,
        envReviewJumpEnabled(gitReady) && !isRemote,
      )}
      <EnvComputerSelector
        tr={tr}
        computers={computers}
        envPanelRef={envPanelRef}
        panelActive={panelActive}
        activeAlias={cleanAlias || null}
        projectPath={projectPath}
        localLabel={localLabel}
        onCloseEnvPanel={onClosePanel}
        onOpenLocalFiles={() => {
          onClosePanel();
          onJump?.({ type: "local" });
        }}
      />
      {row(
        "branch",
        <IconGitBranch size={16} />,
        isRemote ? remoteBranchLabel : branchLabel,
        isRemote ? (
          <span className="sw-env-menu__right-text" title={cleanAlias}>
            {cleanAlias}
          </span>
        ) : (
          <span title={tr("side.env.branchCopied")}>
            <IconCopy size={14} className="sw-env-menu__chev" aria-hidden />
          </span>
        ),
        !isRemote && gitReady && branchName
          ? { type: "branch", branch: branchName }
          : null,
        !isRemote && gitReady && !!branchName,
        isRemote ? tr("side.env.computerRemoteBranchHint") : undefined,
      )}
      {row(
        "push",
        <IconGitCommit size={16} />,
        tr("side.env.push"),
        null,
        !isRemote && gitReady ? { type: "push" } : null,
        !isRemote && gitReady,
        isRemote ? tr("side.env.computerRemoteBranchHint") : undefined,
      )}
    </div>
  );
}
