/**
 * @vitest-environment jsdom
 */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import "@/test/jsdomStubs";
import { StepCard } from "./StepCard";

afterEach(cleanup);

describe("StepCard", () => {
  it("lists each step with its state while work is unfinished", () => {
    render(
      <StepCard
        entries={[
          { content: "Read code", status: "completed" },
          { content: "Write tests", status: "in_progress" },
          { content: "Drop lint", status: "cancelled" },
          { content: "Ship", status: "pending" },
        ]}
        closed={false}
        locale="en"
      />,
    );
    const card = screen.getByRole("region", { name: "Agent steps" });
    expect(card.classList.contains("step-card")).toBe(true);
    expect(card.textContent).toContain("1/4");
    const rows = screen.getAllByRole("listitem");
    expect(rows.map((r) => r.dataset.marker)).toEqual([
      "done",
      "active",
      "cancelled",
      "pending",
    ]);
    expect(rows[1].textContent).toContain("Write tests");
    expect(rows[1].textContent).toContain("In progress");
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  it("renders nothing once every step is finished", () => {
    const { container } = render(
      <StepCard
        entries={[
          { content: "Read code", status: "completed" },
          { content: "Drop lint", status: "cancelled" },
        ]}
        closed={false}
        locale="en"
      />,
    );
    expect(container.firstChild).toBeNull();
  });
});
