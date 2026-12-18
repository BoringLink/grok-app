/**
 * @vitest-environment jsdom
 *
 * 草稿薄岛：草稿里的行内引用段原样交给 Markdown 编辑器，挂载不改写草稿。
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import "@/test/jsdomStubs";
import { cleanup, render } from "@testing-library/react";
import { ComposerDraftEditor } from "@/components/ComposerDraftEditor";
import { getDraft, setDraft } from "@/lib/composerDraftStore";
import { refTokenText } from "@/lib/composerRefToken";

const FILE_TOKEN = refTokenText("file", "src/app/main.ts");

beforeEach(() => {
  setDraft("");
});

afterEach(() => {
  cleanup();
  setDraft("");
});

describe("ComposerDraftEditor", () => {
  it("引用段原样交给编辑器，挂载不改写草稿", () => {
    setDraft(`看 ${FILE_TOKEN} 这里`);
    const { container } = render(<ComposerDraftEditor aria-label="t" />);

    expect(container.querySelector(".ProseMirror")).not.toBeNull();
    expect(getDraft()).toBe(`看 ${FILE_TOKEN} 这里`);
  });
});
