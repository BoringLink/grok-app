/**
 * @vitest-environment jsdom
 *
 * composer 公开入口：挂载的是 Markdown 编辑器；按 DOM 寻址的命令式 API 只认
 * 已挂载编辑器托管的元素。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import "@/test/jsdomStubs";
import { cleanup, render } from "@testing-library/react";
import {
  ComposerEditor,
  insertComposerRefAtom,
  ownsComposerDom,
  removeComposerQueryRange,
  serializeDom,
} from "@/components/composer";

// EditorView.scrollToSelection → Range#getClientRects，jsdom 未实现。
if (typeof Range.prototype.getClientRects !== "function") {
  Range.prototype.getClientRects = () =>
    Object.assign([], { item: () => null }) as unknown as DOMRectList;
}
if (typeof Range.prototype.getBoundingClientRect !== "function") {
  Range.prototype.getBoundingClientRect = () =>
    ({ x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) }) as DOMRect;
}

afterEach(() => {
  cleanup();
});

function mount() {
  const onChange = vi.fn();
  return render(
    <ComposerEditor value="" onChange={onChange} aria-label="t" />,
  );
}

describe("composer 编辑器入口", () => {
  it("挂载 Markdown 编辑器", () => {
    const { container } = mount();
    expect(container.querySelector(".composer-editor-tiptap")).not.toBeNull();
    expect(container.querySelector(".ProseMirror")).not.toBeNull();
  });

  it("ownsComposerDom 只认已挂载编辑器托管的元素", () => {
    const { container } = mount();
    const pm = container.querySelector(".ProseMirror") as HTMLElement;
    expect(ownsComposerDom(null)).toBe(false);
    expect(ownsComposerDom(pm)).toBe(true);
    // 未挂载 / 已卸载的元素一律不认。
    expect(ownsComposerDom(document.createElement("div"))).toBe(false);
  });

  it("实例暂时查不到时不会退化成 textContent", () => {
    // Arrange —— HMR 重执行模块 / 编辑器正在重挂载时，注册表可能暂时查不到 DOM
    const { container } = mount();
    const pm = container.querySelector(".ProseMirror") as HTMLElement;
    expect(typeof serializeDom(pm)).toBe("string");

    const orphan = document.createElement("div");
    orphan.textContent = "# 字面量标题";

    // Act + Assert —— 抛错让调用方回退 getDraft()，而不是把纯文本当草稿
    expect(() => serializeDom(orphan)).toThrow();
  });

  it("命令式引用接口对未托管的元素返回 false", () => {
    const orphan = document.createElement("div");
    expect(
      insertComposerRefAtom(orphan, { from: 0, to: 0, kind: "file", value: "a.ts" }),
    ).toBe(false);
    expect(removeComposerQueryRange(orphan, { from: 0, to: 1 })).toBe(false);
  });
});
