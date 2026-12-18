import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const sourceRoot = resolve(__dirname, "..");
const themeProvider = readFileSync(
  resolve(sourceRoot, "providers/ThemeProvider.tsx"),
  "utf8",
);
const themeContext = readFileSync(
  resolve(sourceRoot, "providers/ThemeShellContext.ts"),
  "utf8",
);

const themeConsumers = [
  "app/AppWorkbench.tsx",
  "hooks/useAppearanceEditorModel.ts",
  "components/settings/AppearanceOpacityCard.tsx",
  "components/settings/AppearanceChromeCard.tsx",
] as const;

describe("appearance provider Fast Refresh boundaries", () => {
  it("keeps the theme context outside the component module", () => {
    expect(themeProvider).toContain('from "@/providers/ThemeShellContext"');
    expect(themeProvider).not.toContain("createContext(");
    expect(themeProvider).not.toContain("export function useThemeShell");
    expect(themeContext).toContain(
      "export const ThemeShellContext = createContext",
    );
    expect(themeContext).toContain("export function useThemeShell");
  });

  it.each(themeConsumers)(
    "imports the stable theme context from %s",
    (relativePath) => {
      const consumer = readFileSync(resolve(sourceRoot, relativePath), "utf8");
      expect(consumer).toContain(
        'import { useThemeShell } from "@/providers/ThemeShellContext";',
      );
      expect(consumer).not.toContain(
        'import { useThemeShell } from "@/providers/ThemeProvider";',
      );
    },
  );
});
