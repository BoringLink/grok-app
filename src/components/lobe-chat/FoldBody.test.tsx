/**
 * @vitest-environment jsdom
 */
import "@/test/jsdomStubs";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FOLD_MS, FOLD_PRESENCE_MS, FoldBody, useFoldMounted } from "./FoldBody";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const CONTENT_PX = 120;

beforeEach(() => {
  // jsdom has no layout: give every box a stable content height.
  Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
    configurable: true,
    get() {
      return CONTENT_PX;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "getBoundingClientRect", {
    configurable: true,
    value() {
      return {
        x: 0,
        y: 0,
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        width: 0,
        height: CONTENT_PX,
        toJSON: () => ({}),
      };
    },
  });
});

function Harness({ initialOpen }: { initialOpen: boolean }) {
  const [open, setOpen] = useState(initialOpen);
  const mounted = useFoldMounted(open);
  return (
    <>
      <button type="button" onClick={() => setOpen((v) => !v)}>
        toggle
      </button>
      <FoldBody open={open} mounted={mounted}>
        {mounted ? <p>body</p> : null}
      </FoldBody>
    </>
  );
}

function box(container: HTMLElement): HTMLElement {
  const el = container.querySelector<HTMLElement>(".chat-fold");
  if (!el) throw new Error("fold box missing");
  return el;
}

describe("FoldBody", () => {
  it("renders a zero-height, inert box while closed", () => {
    const { container } = render(<Harness initialOpen={false} />);
    const el = box(container);

    expect(el.style.height).toBe("0px");
    expect(el.getAttribute("aria-hidden")).toBe("true");
    expect(el.hasAttribute("inert")).toBe(true);
    expect(container.textContent).not.toContain("body");
  });

  it("grows from 0 to the measured content height, then settles to auto", () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame"],
    });
    const { container } = render(<Harness initialOpen={false} />);

    fireEvent.click(container.querySelector("button")!);
    // Locked to 0 for the first frame so the transition has a start value.
    expect(box(container).style.height).toBe("0px");

    act(() => {
      vi.advanceTimersByTime(20);
    });
    expect(box(container).style.height).toBe(`${CONTENT_PX}px`);

    act(() => {
      vi.advanceTimersByTime(FOLD_MS + 40);
    });
    expect(box(container).style.height).toBe("");
    expect(box(container).getAttribute("aria-hidden")).toBeNull();
  });

  it("keeps content mounted through the close transition", () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame"],
    });
    const { container } = render(<Harness initialOpen />);
    act(() => {
      vi.advanceTimersByTime(FOLD_MS + 40);
    });

    fireEvent.click(container.querySelector("button")!);
    expect(container.textContent).toContain("body");
    expect(box(container).style.height).toBe(`${CONTENT_PX}px`);

    act(() => {
      vi.advanceTimersByTime(20);
    });
    expect(box(container).style.height).toBe("0px");
    expect(container.textContent).toContain("body");

    act(() => {
      vi.advanceTimersByTime(FOLD_PRESENCE_MS + 20);
    });
    expect(container.textContent).not.toContain("body");
  });

  it("recovers when toggled again mid-transition", () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame"],
    });
    const { container } = render(<Harness initialOpen={false} />);
    const toggle = container.querySelector("button")!;

    fireEvent.click(toggle);
    act(() => {
      vi.advanceTimersByTime(20);
    });
    // Close before the grow transition ends, then reopen before the close ends.
    fireEvent.click(toggle);
    act(() => {
      vi.advanceTimersByTime(FOLD_MS / 2);
    });
    fireEvent.click(toggle);
    act(() => {
      vi.advanceTimersByTime(FOLD_MS + 60);
    });

    expect(box(container).style.height).toBe("");
    expect(box(container).getAttribute("aria-hidden")).toBeNull();
    expect(container.textContent).toContain("body");
  });

  it("cuts straight to the end state under Reduce Motion", () => {
    const original = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query.includes("prefers-reduced-motion"),
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;

    try {
      const { container } = render(<Harness initialOpen={false} />);
      fireEvent.click(container.querySelector("button")!);
      expect(box(container).style.height).toBe("");
      expect(container.textContent).toContain("body");
    } finally {
      window.matchMedia = original;
    }
  });
});
