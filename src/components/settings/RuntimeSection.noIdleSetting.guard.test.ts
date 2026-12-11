import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const srcRoot = join(__dirname, "..", "..");
const read = (...parts: string[]) =>
  readFileSync(join(srcRoot, ...parts), "utf8");

const runtimeSection = read("components", "settings", "RuntimeSection.tsx");
const catalogRuntime = read("lib", "settingsCatalog", "entries", "runtime.ts");
const enSettings = read("i18n", "messages", "en", "settings.ts");
const processBudget = read("lib", "processBudget.ts");
const apiSettings = read("lib", "api", "settings.ts");

describe("idle recycle minutes setting is gone", () => {
  it("no longer renders the idle minutes row", () => {
    expect(runtimeSection).not.toContain("agentIdleMinutes");
    expect(runtimeSection).not.toContain("settings-anchor-agentIdleMinutes");
  });

  it("is not registered in the settings catalog", () => {
    expect(catalogRuntime).not.toContain("runtime.idle");
    expect(catalogRuntime).not.toContain("settings.agentIdleMinutes");
  });

  it("has no copy key left in the en catalog", () => {
    expect(enSettings).not.toContain("settings.agentIdleMinutes");
    expect(enSettings).not.toContain("settings.agentIdleMinutesDesc");
  });

  it("is absent from the settings type and process budget shape", () => {
    expect(apiSettings).not.toContain("agentIdleMinutes");
    expect(processBudget).not.toContain("idleMinutes");
  });
});
