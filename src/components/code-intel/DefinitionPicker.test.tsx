/**
 * @vitest-environment jsdom
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DefinitionPicker } from "./DefinitionPicker";
import type { MessageKey } from "@/i18n";

afterEach(() => {
  cleanup();
});

const tr = (key: MessageKey) => key;

const locations = [
  { path: "src/a.ts", line: 3, column: 1 },
  { path: "src/b.ts", line: 8, column: 2 },
];

describe("DefinitionPicker", () => {
  it("opens the first candidate on Enter", () => {
    const onSelect = vi.fn();
    render(
      <DefinitionPicker
        open
        locations={locations}
        tr={tr}
        onSelect={onSelect}
        onClose={() => {}}
      />,
    );

    const list = screen.getByRole("listbox");
    fireEvent.keyDown(list, { key: "Enter" });

    expect(onSelect).toHaveBeenCalledWith(locations[0]);
  });

  it("moves the active option with arrow keys and wraps", () => {
    const onSelect = vi.fn();
    render(
      <DefinitionPicker
        open
        locations={locations}
        tr={tr}
        onSelect={onSelect}
        onClose={() => {}}
      />,
    );

    const list = screen.getByRole("listbox");
    fireEvent.keyDown(list, { key: "ArrowDown" });
    fireEvent.keyDown(list, { key: "ArrowDown" });
    fireEvent.keyDown(list, { key: "Enter" });

    expect(onSelect).toHaveBeenCalledWith(locations[0]);
  });

  it("closes on Escape", () => {
    const onClose = vi.fn();
    render(
      <DefinitionPicker
        open
        locations={locations}
        tr={tr}
        onSelect={() => {}}
        onClose={onClose}
      />,
    );

    fireEvent.keyDown(screen.getByRole("listbox"), { key: "Escape" });

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("renders the empty state", () => {
    render(
      <DefinitionPicker
        open
        locations={[]}
        tr={tr}
        onSelect={() => {}}
        onClose={() => {}}
      />,
    );

    expect(screen.getByText("codeIntel.pickerEmpty")).toBeTruthy();
  });
});
