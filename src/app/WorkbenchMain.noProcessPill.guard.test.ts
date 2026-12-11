import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const main = readFileSync(join(__dirname, "WorkbenchMain.tsx"), "utf8");
const workbench = readFileSync(join(__dirname, "AppWorkbench.tsx"), "utf8");
const hostEvents = readFileSync(
  join(__dirname, "..", "hooks", "useSessionHostEvents.ts"),
  "utf8",
);
const en = readFileSync(
  join(__dirname, "..", "i18n", "messages", "en", "core.ts"),
  "utf8",
);
const enFeatures = readFileSync(
  join(__dirname, "..", "i18n", "messages", "en", "features.ts"),
  "utf8",
);

/** `WorkbenchMain` 的 props 类型块，用于确认调用面也已清理。 */
const mainProps = main.split("export type WorkbenchMainProps = {")[1]?.split("};")[0] ?? "";

/** AppWorkbench 中渲染 `<WorkbenchMain …>` 的 JSX 块。 */
const mainCallSite =
  workbench.split("<WorkbenchMain")[1]?.split("</WorkbenchMain>")[0] ?? "";

/** 顶部操作区，用于确认桌面端不再渲染连接状态胶囊。 */
const topActions = main.split('className="main__top-actions"')[1]?.split("</div>")[0] ?? "";

describe("chat top bar has no process status pill", () => {
  it("no longer takes or renders the connection pill", () => {
    expect(main).not.toContain("connPill");
    expect(main).not.toContain("onRetryAgentConnect");
    expect(main).not.toContain("conn.retryHint");
  });

  it("drops the connection props from the component contract", () => {
    expect(mainProps).not.toContain("connPill");
    expect(mainProps).not.toContain("onRetryAgentConnect");
    expect(mainProps).not.toContain("connecting");
  });

  it("stops passing connection state into WorkbenchMain", () => {
    // 块内还包含聊天子组件，它们各自持有 connecting 状态，因此只断言胶囊相关 props。
    expect(mainCallSite).not.toContain("connPill");
    expect(mainCallSite).not.toContain("onRetryAgentConnect");
  });

  it("renders no reconnect control in the top actions", () => {
    expect(topActions).not.toContain("onRetryAgentConnect");
    expect(topActions).not.toContain("conn.");
  });

  it("keeps the mirror link pill (unrelated to agent processes)", () => {
    expect(main).toContain("deriveMirrorClientLinkStatus");
    expect(topActions).toContain("deriveMirrorClientLinkStatus");
  });

  it("keeps the phone account page agent status (separate surface)", () => {
    expect(workbench).toContain("agentStatusLabel={tr(connPill.labelKey as MessageKey)}");
  });
});

describe("idle recycle is gone from the UI", () => {
  it("only capacity reclaim toasts on session://idle_recycled", () => {
    expect(hostEvents).toContain('"session://idle_recycled"');
    expect(hostEvents).toContain("agent.capacityRecycledToast");
    expect(hostEvents).not.toContain("agent.idleRecycledToast");
  });

  it("drops the idle-recycle copy from the catalogs", () => {
    expect(en).not.toContain("agent.idleRecycledToast");
    expect(enFeatures).not.toContain("processBudget.idlePolicy");
  });
});
