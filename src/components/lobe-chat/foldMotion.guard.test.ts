import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const motion = readFileSync(
  resolve(__dirname, "lobe-chat.motion.css"),
  "utf8",
);
const part2 = readFileSync(resolve(__dirname, "lobe-chat.part2.css"), "utf8");
const tokens = readFileSync(resolve(__dirname, "../../styles/tokens.css"), "utf8");
const foldSource = readFileSync(resolve(__dirname, "FoldBody.tsx"), "utf8");

describe("chat fold motion", () => {
  it("folds with a px height transition, not grid track interpolation", () => {
    const rule = motion.match(/\.chat-fold\s*\{([^}]*)\}/)?.[1] ?? "";

    expect(rule).toMatch(/display:\s*flow-root;/);
    expect(rule).toMatch(/overflow:\s*clip;/);
    expect(rule).toMatch(
      /transition:\s*height var\(--motion-fold\) var\(--motion-pane-ease\);/,
    );
    // WKWebView snaps 0fr ↔ 1fr; see treeReveal.ts.
    expect(motion).not.toMatch(/grid-template-rows:\s*0fr/);
    expect(motion).not.toMatch(/interpolate-size/);
  });

  it("keeps the fold duration in one JS/CSS pair", () => {
    expect(tokens).toMatch(/--motion-fold:\s*180ms;/);
    expect(tokens).toMatch(
      /@media \(prefers-reduced-motion: reduce\)\s*\{[\s\S]*--motion-fold:\s*0ms;/,
    );
    expect(foldSource).toMatch(/export const FOLD_MS = 180;/);
  });

  it("does not hard-cut a collapsing body with display:none", () => {
    expect(part2).not.toMatch(
      /\.grok-thought\.is-collapsed \.grok-thought__body\s*\{[^}]*display:\s*none;/,
    );
    expect(part2).not.toMatch(
      /\.grok-fragments\.is-collapsed \.grok-fragments__body\s*\{[^}]*display:\s*none;/,
    );
  });
});
