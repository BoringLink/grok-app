/**
 * Appearance · Theme layout: one scrolling look stack.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const section = readFileSync(
  resolve(__dirname, "../components/settings/AppearanceSection.tsx"),
  "utf8",
);
const css = readFileSync(
  resolve(__dirname, "../styles/settings.part3.css"),
  "utf8",
);
const wallpaperCss = readFileSync(
  resolve(__dirname, "../styles/settings.part4.css"),
  "utf8",
);

describe("appearance theme layout", () => {
  it("stacks theme, wallpaper, then chrome in one column", () => {
    const layout = section.indexOf("settings-appearance-theme-layout");
    const theme = section.indexOf('id="settings-anchor-theme"');
    const wallpaper = section.indexOf('id="settings-anchor-wallpaper"');
    const chrome = section.indexOf("<AppearanceChromeCard");
    expect(layout).toBeGreaterThanOrEqual(0);
    expect(theme).toBeGreaterThan(layout);
    expect(wallpaper).toBeGreaterThan(theme);
    expect(chrome).toBeGreaterThan(wallpaper);
    expect(section).not.toContain("settings-appearance-duo");
    expect(section).not.toContain("settings-appearance-theme-layout__rail");
    expect(section).toContain("settings.wallpaperBlurMacHint");
  });

  it("scrolls the look stack without compressing card content height", () => {
    expect(css).toMatch(
      /\.settings-appearance-theme-layout\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\)/s,
    );
    expect(css).toMatch(
      /\.settings-appearance-theme-layout__main\s*\{[^}]*overflow-y:\s*auto/s,
    );
    expect(css).toMatch(
      /\.settings-appearance-theme-layout__main,\s*\.settings-appearance-interface\s*\{[^}]*gap:\s*14px/s,
    );
    expect(css).toMatch(
      /\.settings-appearance-theme-layout__main\s*>\s*\.settings-card,\s*\.settings-appearance-interface\s*>\s*\.settings-card\s*\{[^}]*flex:\s*0 0 auto/s,
    );
    expect(wallpaperCss).toMatch(/\.settings-wallpaper--split/);
    expect(wallpaperCss).toMatch(
      /\.settings-wallpaper--split\s*\{[^}]*align-items:\s*start/s,
    );
    expect(wallpaperCss).toMatch(
      /\.settings-wallpaper--split \.settings-wallpaper__preview\s*\{[^}]*height:\s*auto/s,
    );
    expect(wallpaperCss).not.toMatch(
      /\.settings-wallpaper--split \.settings-wallpaper__preview\s*\{[^}]*height:\s*100%/s,
    );
  });

  it("wraps wallpaper controls from card width without distorting the preview", () => {
    expect(section).toContain(
      'className="settings-row settings-row--stack settings-wallpaper-host"',
    );
    expect(wallpaperCss).toMatch(
      /\.settings-wallpaper--split\s*\{[^}]*display:\s*flex;[^}]*flex-flow:\s*row wrap;/s,
    );
    expect(wallpaperCss).toMatch(
      /\.settings-wallpaper--split \.settings-wallpaper__preview-wrap\s*\{[^}]*flex:\s*1\.4 1 320px;[^}]*min-width:\s*min\(320px, 100%\);/s,
    );
    expect(wallpaperCss).toMatch(
      /\.settings-wallpaper__side\s*\{[^}]*flex:\s*1 1 220px;[^}]*min-width:\s*min\(220px, 100%\);/s,
    );
    expect(wallpaperCss).toMatch(
      /\.settings-wallpaper--split \.settings-wallpaper__preview\s*\{[^}]*aspect-ratio:\s*16 \/ 10;[^}]*min-height:\s*0;/s,
    );
    expect(wallpaperCss).toMatch(
      /\.settings-wallpaper__sliders\s*\{[^}]*flex:\s*1 0 100%;/s,
    );
    expect(section).toContain('t("settings.wallpaperUpload")');
    expect(section).not.toContain("WallpaperSourceModal");
    expect(section).not.toContain("settings.wallpaperFind");
  });
});
