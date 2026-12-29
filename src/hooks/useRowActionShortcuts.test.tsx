/**
 * @vitest-environment jsdom
 */

import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SHORTCUT_REMAP_STORAGE_KEY } from "@/lib/shortcutRemap";
import { useRowActionShortcuts } from "./useRowActionShortcuts";

function Harness({
  onAction,
  active = false,
}: {
  onAction: (target: { kind: string; id: string }, action: string) => boolean;
  active?: boolean;
}) {
  useRowActionShortcuts({ onAction });
  return (
    <div
      className={active ? "tree-l3 tree-l3--active" : "tree-l3"}
      data-session-id="s1"
      role="button"
      tabIndex={0}
    >
      Chat
    </div>
  );
}

afterEach(() => {
  cleanup();
  localStorage.removeItem(SHORTCUT_REMAP_STORAGE_KEY);
});

describe("useRowActionShortcuts", () => {
  it("archives the hovered session on Cmd+Shift+E", () => {
    const onAction = vi.fn(() => true);
    const { getByRole } = render(<Harness onAction={onAction} />);
    const row = getByRole("button");
    fireEvent.pointerOver(row);
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "e",
          metaKey: true,
          shiftKey: true,
          bubbles: true,
        }),
      );
    });
    expect(onAction).toHaveBeenCalledWith(
      { kind: "session", id: "s1" },
      "archive",
    );
  });

  it("ignores a bare E or Delete", () => {
    const onAction = vi.fn(() => true);
    const { getByRole } = render(<Harness onAction={onAction} />);
    fireEvent.pointerOver(getByRole("button"));
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "e", bubbles: true }),
      );
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Delete", bubbles: true }),
      );
    });
    expect(onAction).not.toHaveBeenCalled();
  });

  it("deletes the focused session on Cmd+D", () => {
    const onAction = vi.fn(() => true);
    const { getByRole } = render(<Harness onAction={onAction} />);
    getByRole("button").focus();
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "d",
          metaKey: true,
          bubbles: true,
        }),
      );
    });
    expect(onAction).toHaveBeenCalledWith(
      { kind: "session", id: "s1" },
      "delete",
    );
  });

  it("forks a focused session on Cmd+Shift+F", () => {
    const onAction = vi.fn(() => true);
    const { getByRole } = render(<Harness onAction={onAction} />);
    getByRole("button").focus();
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "f",
          metaKey: true,
          shiftKey: true,
          bubbles: true,
        }),
      );
    });
    expect(onAction).toHaveBeenCalledWith(
      { kind: "session", id: "s1" },
      "fork",
    );
  });

  it("pins a focused session", () => {
    const onAction = vi.fn(() => true);
    const { getByRole } = render(<Harness onAction={onAction} />);
    getByRole("button").focus();
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "p",
          metaKey: true,
          shiftKey: true,
          bubbles: true,
        }),
      );
    });
    expect(onAction).toHaveBeenCalledWith(
      { kind: "session", id: "s1" },
      "pin",
    );
  });

  it("archives the current session while the composer is focused", () => {
    const onAction = vi.fn(() => true);
    render(
      <>
        <Harness onAction={onAction} active />
        <div className="composer-editor-wrap">
          <div
            className="composer-editor-tiptap"
            contentEditable
            aria-label="composer"
          />
        </div>
      </>,
    );
    document.querySelector<HTMLElement>("[aria-label=composer]")!.focus();
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "e",
          metaKey: true,
          shiftKey: true,
          bubbles: true,
        }),
      );
    });
    expect(onAction).toHaveBeenCalledWith(
      { kind: "session", id: "s1" },
      "archive",
    );
  });

  it("ignores Cmd+D while find, the editor, or the terminal is focused", () => {
    const onAction = vi.fn(() => true);
    render(
      <>
        <Harness onAction={onAction} active />
        <input className="chat-find__input" aria-label="find" />
        <div className="cm-editor">
          <div className="cm-content" contentEditable aria-label="editor" />
        </div>
        <div className="xterm">
          <textarea aria-label="terminal" />
        </div>
      </>,
    );
    for (const label of ["find", "editor", "terminal"]) {
      onAction.mockClear();
      document.querySelector<HTMLElement>(`[aria-label=${label}]`)!.focus();
      act(() => {
        window.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "d",
            metaKey: true,
            bubbles: true,
          }),
        );
      });
      expect(onAction).not.toHaveBeenCalled();
    }
  });

  it("falls through when the hovered row is gone", () => {
    const onAction = vi.fn(() => true);
    const { getByRole } = render(<Harness onAction={onAction} active />);
    const row = getByRole("button");
    fireEvent.pointerOver(row);
    row.removeAttribute("data-session-id");
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "e",
          metaKey: true,
          shiftKey: true,
          bubbles: true,
        }),
      );
    });
    expect(onAction).not.toHaveBeenCalled();
  });

  it("yields when a remapped global owns the chord", () => {
    localStorage.setItem(
      SHORTCUT_REMAP_STORAGE_KEY,
      JSON.stringify({ search: "mod+shift+e" }),
    );
    const onAction = vi.fn(() => true);
    const { getByRole } = render(<Harness onAction={onAction} />);
    getByRole("button").focus();
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "e",
          metaKey: true,
          shiftKey: true,
          bubbles: true,
        }),
      );
    });
    expect(onAction).not.toHaveBeenCalled();
  });

  it("ignores chords while renaming the row", () => {
    const onAction = vi.fn(() => true);
    render(
      <>
        <Harness onAction={onAction} active />
        <div className="tree-l3 tree-l3--renaming" data-session-id="s1">
          <input aria-label="rename" />
        </div>
      </>,
    );
    document.querySelector<HTMLInputElement>("[aria-label=rename]")!.focus();
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "e",
          metaKey: true,
          shiftKey: true,
          bubbles: true,
        }),
      );
    });
    expect(onAction).not.toHaveBeenCalled();
  });
});
