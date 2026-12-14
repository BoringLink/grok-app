import { afterEach, describe, expect, it, vi } from "vitest";
import type { BrowserElementDescriptor } from "./types";

const state = vi.hoisted(() => ({ draft: "", kind: "tiptap" }));
vi.mock("@/components/composer/editorPref", () => ({
  composerEditorKind: () => state.kind,
}));
vi.mock("@/lib/composerDraftStore", () => ({
  getDraft: () => state.draft,
  setDraft: (value: string) => { state.draft = value; },
}));

import {
  browserElementAgentText,
  browserElementToken,
  insertBrowserElementChip,
  parseBrowserElementToken,
} from "./elementChip";

const descriptor: BrowserElementDescriptor = {
  v: 1,
  componentName: "Card%]\\\"\n",
  tag: "div",
  id: "id\"",
  classes: ["item"] ,
  cssPath: "main > div:nth-child(1)",
  text: "hello\nworld",
  html: "<div>hello</div>",
  rect: { x: 1, y: 2, w: 30, h: 40 },
  dpr: 2,
  url: "https://example.test/a",
};

afterEach(() => {
  state.draft = "";
  state.kind = "tiptap";
  vi.clearAllMocks();
});

describe("browser element composer chip", () => {
  it("round-trips escaped descriptor data and rejects malformed or unsupported payloads", () => {
    const token = browserElementToken(descriptor);
    expect(token).toContain("%25");
    expect(token).toContain("%5D");
    expect(parseBrowserElementToken(token)).toEqual(descriptor);
    expect(parseBrowserElementToken("[[el:{bad}]]")).toBeNull();
    expect(parseBrowserElementToken(JSON.stringify({ ...descriptor, v: 2 }))).toBeNull();
  });

  it("inserts a stored atom token for TipTap and readable text for legacy", () => {
    state.draft = "before ";
    expect(insertBrowserElementChip(descriptor)).toEqual({ inserted: "chip" });
    expect(state.draft).toBe(`before ${browserElementToken(descriptor)} `);

    state.draft = "before ";
    state.kind = "legacy";
    expect(insertBrowserElementChip(descriptor)).toEqual({ inserted: "text" });
    expect(state.draft).toBe(`before ${browserElementAgentText(descriptor)} `);
  });

  it("keeps literal %5D / %25 in the payload intact (no double unescape)", () => {
    const literal = { ...descriptor, text: "100%5D and %25 done" };
    expect(parseBrowserElementToken(browserElementToken(literal))).toEqual(
      literal,
    );
    // 段落值形态（draftDoc 已解转义）同样只解一次。
    expect(parseBrowserElementToken(JSON.stringify(literal))).toEqual(literal);
  });

  it("separates the chip from preceding text that has no trailing space", () => {
    state.draft = "看看这个";
    insertBrowserElementChip(descriptor);
    expect(state.draft).toBe(`看看这个 ${browserElementToken(descriptor)} `);
  });
});
