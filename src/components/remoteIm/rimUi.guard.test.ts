/**
 * Structural guard: Remote IM UI must not use native checkbox/radio/select.
 * Project chrome only: Select, ui-check, ext-switch, settings-seg.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(__dirname, "..");

const FILES = [
  "RemoteImChannelPanel.tsx",
  "RemoteImLayout.tsx",
  "RemoteImOverview.tsx",
  "remoteIm/RimControls.tsx",
];

describe("Remote IM UI chrome guard", () => {
  for (const rel of FILES) {
    it(`${rel} avoids native checkbox/radio/select`, () => {
      const src = readFileSync(join(ROOT, rel), "utf8");
      expect(src).not.toMatch(/type=["']checkbox["']/);
      expect(src).not.toMatch(/type=["']radio["']/);
      expect(src).not.toMatch(/<select[\s>]/);
      // Must not use our earlier ad-hoc rim-switch/rim-radio labels for native
      expect(src).not.toMatch(/rim-switch/);
      expect(src).not.toMatch(/rim-radio/);
    });
  }

  it("RimControls reuses shared ui-check + ext-switch controls", () => {
    const src = readFileSync(join(ROOT, "remoteIm/RimControls.tsx"), "utf8");
    expect(src).toContain("UiSwitch as RimSwitch");
    expect(src).toContain("UiCheck as RimCheck");
    expect(src).toContain('from "@/components/settings/shared"');
  });

  it("ChannelPanel uses settings chrome and shared Select/SegmentedControl", () => {
    const src = readFileSync(join(ROOT, "RemoteImChannelPanel.tsx"), "utf8");
    expect(src).toContain("settings-card");
    expect(src).toContain("settings-row");
    expect(src).toContain("settings-input");
    expect(src).toContain("RimCheck");
    expect(src).toContain("RimSwitch");
    expect(src).toContain("<Select");
    expect(src).toContain("<SegmentedControl");
  });

  it("ChannelPanel secrets use RimSecretField (masked by default)", () => {
    const src = readFileSync(join(ROOT, "RemoteImChannelPanel.tsx"), "utf8");
    expect(src).toContain("RimSecretField");
    expect(src).toContain("classifyChannelHealth");
    expect(src).toContain("channelHasDeepHealth");
  });

  it("ChannelPanel schema-driven channel guide + draft health without window.confirm", () => {
    const src = readFileSync(join(ROOT, "RemoteImChannelPanel.tsx"), "utf8");
    expect(src).toContain("data-feishu-guide");
    expect(src).toContain("draftOptions");
    expect(src).toContain("guideKeyPrefix");
    expect(src).not.toMatch(/window\.confirm/);
    expect(src).not.toMatch(/window\.alert/);
    expect(src).not.toMatch(/window\.prompt/);
  });

  it("Overview has local event timeline without window.confirm", () => {
    const src = readFileSync(join(ROOT, "RemoteImOverview.tsx"), "utf8");
    expect(src).toContain("loadRimEventTimeline");
    expect(src).toContain("clearRimEventTimeline");
    expect(src).toContain("GlassModal");
    expect(src).not.toMatch(/window\.confirm/);
  });

  it("Overview resilience honesty: reconnect + soft-fail empties + rate notes", () => {
    const src = readFileSync(join(ROOT, "RemoteImOverview.tsx"), "utf8");
    expect(src).toContain("classifyRecoveryStatus");
    expect(src).toContain("planBridgeReconnectAction");
    expect(src).toContain("classifyChannelsEmptyState");
    expect(src).toContain("classifyTimelineEmptyState");
    expect(src).toContain("displayBridgeLastError");
    expect(src).toContain("shouldShowResilienceHonestyNotes");
    expect(src).toContain("rateLimitPolicyFacts");
    expect(src).toContain('data-rim-reconnect="1"');
    expect(src).toContain('data-rim-resilience-notes="1"');
    expect(src).not.toMatch(/window\.confirm/);
  });

  it("Overview security ops checklist without window.confirm", () => {
    const src = readFileSync(join(ROOT, "RemoteImOverview.tsx"), "utf8");
    expect(src).toContain("buildRemoteSecurityChecklist");
    expect(src).toContain("formatRemoteSecuritySummaryText");
    expect(src).toContain("data-rim-security-risk");
    expect(src).toContain("yoloConfirm");
    expect(src).not.toMatch(/window\.confirm/);
    expect(src).not.toMatch(/window\.alert/);
    expect(src).not.toMatch(/window\.prompt/);
  });

  it("RimControls exports RimSecretField", () => {
    const src = readFileSync(join(ROOT, "remoteIm/RimControls.tsx"), "utf8");
    expect(src).toContain("export function RimSecretField");
    expect(src).toContain('type={revealed ? "text" : "password"}');
  });

  it("ChannelPanel is schema-driven with no per-channel branches", () => {
    const src = readFileSync(join(ROOT, "RemoteImChannelPanel.tsx"), "utf8");
    expect(src).toContain("validateBindFields");
    expect(src).toContain("secretFormValue");
    expect(src).not.toMatch(/channelId === "/);
  });

  it("Layout lists channels flat from the schema catalog", () => {
    const src = readFileSync(join(ROOT, "RemoteImLayout.tsx"), "utf8");
    expect(src).toContain("CHANNEL_SCHEMAS.map");
    expect(src).not.toContain("rim-sidebar__group-label");
  });
});
