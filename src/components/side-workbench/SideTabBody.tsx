/**
 * Per-kind body for Side Workbench (non-file kinds; files use FilesWorkspace).
 */

import { lazy, Suspense, useMemo } from "react";
import { createT, type Locale } from "@/i18n";
import type { SideTab } from "@/lib/sideWorkbench";
import { BrowserTab } from "./BrowserTab";
import { SubagentActivityTab } from "./SubagentActivityTab";

// xterm (~450KB vendor chunk) only loads when a terminal tab is actually
// shown — not with every side-panel open.
const TerminalTab = lazy(async () => {
  const m = await import("./TerminalTab");
  return { default: m.TerminalTab };
});

export type SideTabBodyProps = {
  locale: Locale | string;
  tab: SideTab;
  projectPath?: string | null;
  sshAlias?: string | null;
  active?: boolean;
  sessionId?: string | null;
  onBrowserUrlChange?: (tabId: string, url: string, title?: string) => void;
};

export function SideTabBody({
  locale,
  tab,
  projectPath = null,
  sshAlias = null,
  active = true,
  sessionId = null,
  onBrowserUrlChange,
}: SideTabBodyProps) {
  const tr = useMemo(() => createT(locale as Locale), [locale]);

  if (tab.kind === "browser") {
    return (
      <BrowserTab
        locale={locale}
        tabId={tab.id}
        sideBrowserLabel={tab.webviewLabel}
        url={tab.url}
        title={tab.title || tab.name}
        active={active}
        sshAlias={sshAlias}
        onUrlChange={(url, nextTitle) =>
          onBrowserUrlChange?.(tab.id, url, nextTitle)
        }
      />
    );
  }

  if (tab.kind === "terminal") {
    return (
      <Suspense fallback={null}>
        <TerminalTab
          locale={locale}
          tabId={tab.id}
          ownerKey={tab.ownerKey ?? null}
          projectPath={projectPath}
          sshAlias={sshAlias}
          active={active}
        />
      </Suspense>
    );
  }

  if (tab.kind === "subagents") {
    return <SubagentActivityTab locale={locale} sessionId={sessionId} />;
  }

  let title = tab.name;
  if (tab.kind === "file") title = tr("side.placeholder.file");
  else if (tab.kind === "review") title = tr("side.placeholder.review");
  else if (tab.kind === "plan") title = tr("side.placeholder.plan");

  const detail =
    tab.kind === "file" && tab.path ? tab.path : tab.name;

  return (
    <div
      className="sw-body sw-body--placeholder"
      data-testid={`side-body-${tab.kind}`}
      data-side-kind={tab.kind}
    >
      <div className="sw-body__title">{title}</div>
      {detail ? <div className="sw-body__detail">{detail}</div> : null}
    </div>
  );
}
