/**
 * @vitest-environment jsdom
 */
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import "@/test/jsdomStubs";
import { createT } from "@/i18n";
import { TurnRecoveryBanner } from "./TurnRecoveryBanner";

afterEach(() => {
  cleanup();
});

describe("TurnRecoveryBanner", () => {
  it("tells the user the turn is retrying and lets them stop", () => {
    const onStop = vi.fn();
    const { getByTestId, getByRole } = render(
      <TurnRecoveryBanner tr={createT("en")} onStop={onStop} />,
    );
    const banner = getByTestId("turn-recovery");
    expect(banner.textContent).toContain("Retrying this turn");
    expect(banner.textContent).toContain("Work so far is kept");
    fireEvent.click(getByRole("button", { name: "Stop" }));
    expect(onStop).toHaveBeenCalledOnce();
  });
});
