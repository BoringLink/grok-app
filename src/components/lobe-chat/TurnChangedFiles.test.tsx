/**
 * @vitest-environment jsdom
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { TurnChangedFiles } from "./TurnChangedFiles";

afterEach(cleanup);

describe("TurnChangedFiles expand control", () => {
  it("renders the disclosure control as a centered icon, not a text glyph", () => {
    // Arrange / Act
    render(<TurnChangedFiles paths={["src/a.ts"]} locale="en" />);
    const chev = document.querySelector(".lobe-turn-changed__chev");

    // Assert —— 文本三角（▸）字号与基线不受控，改为固定 14px 图标盒子
    expect(chev).not.toBeNull();
    expect(chev?.querySelector("svg")).not.toBeNull();
    expect(chev?.textContent).toBe("");
  });

  it("rotates the disclosure icon while the diff is open", () => {
    // Arrange
    render(<TurnChangedFiles paths={["src/a.ts"]} locale="en" />);
    const chev = document.querySelector(".lobe-turn-changed__chev");
    expect(chev?.classList.contains("lobe-turn-changed__chev--open")).toBe(
      false,
    );

    // Act
    fireEvent.click(screen.getByLabelText("Expand diff for a.ts"));

    // Assert
    const openChev = document.querySelector(".lobe-turn-changed__chev");
    expect(openChev?.classList.contains("lobe-turn-changed__chev--open")).toBe(
      true,
    );
  });
});
