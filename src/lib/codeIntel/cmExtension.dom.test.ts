/**
 * @vitest-environment jsdom
 */
import "@/test/jsdomStubs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { javascript } from "@codemirror/lang-javascript";
import { syntaxTree } from "@codemirror/language";
import { createCodeIntelExtension } from "./cmExtension";

vi.mock("@codemirror/language", async (importOriginal) => {
  const original = await importOriginal<typeof import("@codemirror/language")>();
  return { ...original, syntaxTree: vi.fn(original.syntaxTree) };
});

const DOC = "const target = 1;\ntarget();";

let view: EditorView | null = null;
let restoreRaf: () => void = () => {};

function nextFrame(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** jsdom has no layout: give the content a box and map pointer → offset. */
function mount(doc = DOC): { view: EditorView; posAtCoords: ReturnType<typeof vi.fn> } {
  const posAtCoords = vi.fn<(coords: { x: number; y: number }) => number>(() => DOC.indexOf("target"));
  view = new EditorView({
    state: EditorState.create({
      doc,
      extensions: [
        javascript({ typescript: true }),
        createCodeIntelExtension({ enabled: true, language: "typescript", platform: "mac" }),
      ],
    }),
    parent: document.body,
  });
  view.contentDOM.getBoundingClientRect = () =>
    ({ left: 0, top: 0, right: 400, bottom: 300, width: 400, height: 300, x: 0, y: 0 }) as DOMRect;
  view.posAtCoords = posAtCoords as unknown as EditorView["posAtCoords"];
  return { view, posAtCoords };
}

function movePointer(target: EditorView, init: MouseEventInit = {}) {
  target.dom.dispatchEvent(new MouseEvent("mouseenter"));
  target.dom.dispatchEvent(
    new MouseEvent("mousemove", { bubbles: true, clientX: 12, clientY: 12, ...init }),
  );
}

function pill(): Element | null {
  return document.querySelector(".cm-code-intel-link");
}

beforeEach(() => {
  const original = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = ((callback: FrameRequestCallback) =>
    setTimeout(() => callback(performance.now()), 0)) as unknown as typeof requestAnimationFrame;
  globalThis.cancelAnimationFrame = ((id: number) =>
    clearTimeout(id)) as typeof cancelAnimationFrame;
  restoreRaf = () => {
    globalThis.requestAnimationFrame = original;
  };
});

afterEach(() => {
  view?.destroy();
  view = null;
  restoreRaf();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("modifier link plugin", () => {
  it("reveals the pill from cached pointer data without layout or syntax work on keydown", async () => {
    const syntaxTreeSpy = syntaxTree as unknown as { mock: { calls: unknown[][] } };
    const { view: editor, posAtCoords } = mount();
    vi.mocked(syntaxTree).mockClear();
    movePointer(editor);
    await nextFrame();
    expect(pill()).toBeNull();
    expect(posAtCoords).toHaveBeenCalledTimes(1);
    const pointerFrameSyntaxReads = syntaxTreeSpy.mock.calls.length;
    expect(pointerFrameSyntaxReads).toBeGreaterThan(0);

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Meta" }));
    await nextFrame();
    expect(pill()?.textContent).toBe("target");
    expect(posAtCoords).toHaveBeenCalledTimes(1);
    expect(syntaxTree).toHaveBeenCalledTimes(pointerFrameSyntaxReads);

    window.dispatchEvent(new KeyboardEvent("keyup", { key: "Meta" }));
    await nextFrame();
    expect(pill()).toBeNull();
  });

  it("reveals the pill when the pointer moves in with the modifier already held", async () => {
    const { view: editor } = mount();
    movePointer(editor, { metaKey: true });
    await nextFrame();

    expect(pill()?.textContent).toBe("target");
  });

  it("skips tokens that cannot resolve, so hover stays free", async () => {
    const { view: editor, posAtCoords } = mount();
    posAtCoords.mockReturnValue(DOC.indexOf("const") + 1);
    movePointer(editor);
    await nextFrame();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Meta" }));
    await nextFrame();

    expect(pill()).toBeNull();
  });
});
