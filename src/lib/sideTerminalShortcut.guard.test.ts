import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

describe("side picker shortcut route", () => {
  it("opens a side terminal tab once per key press", () => {
    const source = readFileSync(
      resolve(__dirname, "../app/AppWorkbench.tsx"),
      "utf8",
    );
    const route = source.match(
      /case "sideTerminal":([\s\S]*?)case "liveVoice":/,
    );

    expect(route).not.toBeNull();
    expect(route?.[1]).toMatch(/if \(matched === "sideTerminal" && e\.repeat\) return;/);
    expect(route?.[1]).toMatch(/openSidePicker\(SIDE_PICKER_KIND_BY_SHORTCUT\[matched\]\)/);
  });

  it("routes ⌘T (sideTasks) through the same picker path", () => {
    const source = readFileSync(
      resolve(__dirname, "../app/AppWorkbench.tsx"),
      "utf8",
    );
    expect(source).toMatch(/case "sideTasks":\s*case "sideTerminal":/);
  });
});
