import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const main = readFileSync(join(__dirname, "WorkbenchMain.tsx"), "utf8");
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

describe("chat top bar has no process status pill", () => {
  it("no longer takes or renders the connection pill", () => {
    expect(main).not.toContain("connPill");
    expect(main).not.toContain("onRetryAgentConnect");
    expect(main).not.toContain("conn.retryHint");
  });

  it("keeps the mirror link pill (unrelated to agent processes)", () => {
    expect(main).toContain("deriveMirrorClientLinkStatus");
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
