import { describe, expect, it } from "vitest";
import { resolveStepCard, shouldShowStepCard, stepMarker } from "./stepCard";

describe("stepMarker", () => {
  it("maps each entry status to a marker", () => {
    expect(stepMarker("pending")).toBe("pending");
    expect(stepMarker("unknown")).toBe("pending");
    expect(stepMarker("in_progress")).toBe("active");
    expect(stepMarker("completed")).toBe("done");
    expect(stepMarker("cancelled")).toBe("cancelled");
  });
});

describe("shouldShowStepCard", () => {
  const open = { userClosed: false };

  it("shows while any step is pending or in progress", () => {
    expect(
      shouldShowStepCard(
        [
          { content: "Read code", status: "completed" },
          { content: "Write tests", status: "in_progress" },
          { content: "Ship", status: "pending" },
        ],
        open,
      ),
    ).toBe(true);
    expect(
      shouldShowStepCard([{ content: "Ship", status: "pending" }], open),
    ).toBe(true);
  });

  it("hides when every step is completed or cancelled", () => {
    expect(
      shouldShowStepCard(
        [
          { content: "Read code", status: "completed" },
          { content: "Skip lint", status: "cancelled" },
        ],
        open,
      ),
    ).toBe(false);
  });

  it("hides when there are no steps", () => {
    expect(shouldShowStepCard([], open)).toBe(false);
    expect(shouldShowStepCard([{}, null], open)).toBe(false);
  });

  it("hides after the user closed the plan cycle", () => {
    expect(
      shouldShowStepCard([{ content: "Ship", status: "pending" }], {
        userClosed: true,
      }),
    ).toBe(false);
  });
});

describe("resolveStepCard", () => {
  it("lists steps with markers and the completed count", () => {
    const card = resolveStepCard(
      [
        { content: "Read code", status: "completed" },
        { content: "Write tests", status: "in_progress" },
        { content: "Drop lint", status: "cancelled" },
        "Ship",
      ],
      { userClosed: false },
    );
    expect(card).toEqual({
      completed: 1,
      total: 4,
      steps: [
        { content: "Read code", marker: "done" },
        { content: "Write tests", marker: "active" },
        { content: "Drop lint", marker: "cancelled" },
        { content: "Ship", marker: "pending" },
      ],
    });
  });

  it("returns null for a finished plan", () => {
    expect(
      resolveStepCard([{ content: "Done", status: "done" }], {
        userClosed: false,
      }),
    ).toBeNull();
  });
});
