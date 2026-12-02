/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { MessageRegenerateButton } from "./MessageAction";

afterEach(() => {
  cleanup();
});

describe("MessageRegenerateButton", () => {
  it("renders a single click target without a model picker", () => {
    const { container } = render(
      <MessageRegenerateButton label="Regenerate" onRegenerate={() => {}} />,
    );
    expect(container.querySelectorAll("button")).toHaveLength(1);
    expect(
      container.querySelector(".lobe-chat-regen"),
    ).toBeNull();
  });

  it("regenerates with the composer model through the one click", () => {
    const onRegenerate = vi.fn();
    const { getByRole } = render(
      <MessageRegenerateButton label="Regenerate" onRegenerate={onRegenerate} />,
    );
    fireEvent.click(getByRole("button", { name: "Regenerate" }));
    expect(onRegenerate).toHaveBeenCalledTimes(1);
  });

  it("uses onPrimary instead when the error can continue", () => {
    const onRegenerate = vi.fn();
    const onPrimary = vi.fn();
    const { getByRole } = render(
      <MessageRegenerateButton
        label="Continue"
        onRegenerate={onRegenerate}
        onPrimary={onPrimary}
      />,
    );
    fireEvent.click(getByRole("button", { name: "Continue" }));
    expect(onPrimary).toHaveBeenCalledTimes(1);
    expect(onRegenerate).not.toHaveBeenCalled();
  });

  it("does nothing while disabled", () => {
    const onRegenerate = vi.fn();
    const { getByRole } = render(
      <MessageRegenerateButton
        label="Regenerate"
        disabled
        onRegenerate={onRegenerate}
      />,
    );
    fireEvent.click(getByRole("button", { name: "Regenerate" }));
    expect(onRegenerate).not.toHaveBeenCalled();
  });
});
