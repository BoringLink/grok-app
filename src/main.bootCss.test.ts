import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));

describe("boot CSS", () => {
  const src = readFileSync(join(here, "main.tsx"), "utf8");

  it("does not import streamdown styles in main.tsx", () => {
    expect(src).not.toContain("streamdown/styles.css");
  });

  it("loads PetApp and App through dynamic import", () => {
    expect(src).not.toMatch(/import\s+App\s+from\s+["']\.\/App["']/);
    expect(src).not.toMatch(/import\s+\{\s*PetApp\s*\}\s+from/);
    expect(src).toContain('import("./components/pet/PetApp")');
    expect(src).toContain('import("./App")');
  });

  it("ignores a stored colour palette from older builds", () => {
    expect(src).not.toMatch(/loadSkin|applySkin|data-skin|grok-app\.skin/);
    const styles = join(here, "styles");
    for (const name of readdirSync(styles).filter((n) => n.endsWith(".css"))) {
      const css = readFileSync(join(styles, name), "utf8");
      const rootRules = css
        .split("\n")
        .filter((line) => line.includes("[data-skin"))
        .filter((line) => !line.includes(".export-image-skin__swatch"));
      expect(rootRules, name).toEqual([]);
    }
  });
});
