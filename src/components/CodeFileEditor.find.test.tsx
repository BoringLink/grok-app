/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import "@/test/jsdomStubs";
import { CodeFileEditor } from "./CodeFileEditor";

const findLabels = {
  placeholder: "Find in file…",
  aria: "Find in file",
  prev: "Previous match",
  next: "Next match",
  close: "Close find",
  count: "{current} / {total}",
  noMatches: "No matches",
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("CodeFileEditor find", () => {
  it("uses the shared find bar and marks every match", async () => {
    const { container } = render(
      <CodeFileEditor
        value={"alpha\nbeta\nbeta gamma\n"}
        fileName="alpha.ts"
        onChange={() => {}}
        ariaLabel="Edit alpha.ts"
        findLabels={findLabels}
      />,
    );

    const content = container.querySelector(".cm-content");
    await waitFor(() => expect(content).not.toBeNull());
    (content as HTMLElement).focus();

    await userEvent.keyboard("{Meta>}f{/Meta}");

    const input = await screen.findByRole("searchbox", {
      name: "Find in file…",
    });
    // CodeMirror's own bottom panel is bypassed in favor of the shared bar.
    expect(container.querySelector(".cm-search")).toBeNull();
    expect(screen.getByTestId("code-find-bar").parentElement).toHaveClass(
      "rp-find-overlay",
    );

    await userEvent.type(input, "beta");
    expect(screen.getByText("1 / 2")).toBeInTheDocument();
    await waitFor(() => {
      expect(container.querySelectorAll(".cm-find-hit")).toHaveLength(2);
    });
    expect(
      container.querySelectorAll(".cm-find-hit--active"),
    ).toHaveLength(1);

    await userEvent.click(screen.getByRole("button", { name: "Next match" }));
    expect(screen.getByText("2 / 2")).toBeInTheDocument();
  });

  it("seeds the query from the selected word", async () => {
    const { container } = render(
      <CodeFileEditor
        value={"sharedTarget = value\nother()\n"}
        fileName="alpha.ts"
        onChange={() => {}}
        ariaLabel="Edit alpha.ts"
        findLabels={findLabels}
      />,
    );

    const content = container.querySelector(".cm-content");
    await waitFor(() => expect(content).not.toBeNull());
    (content as HTMLElement).focus();
    await userEvent.keyboard(
      "{Shift>}{ArrowRight}{ArrowRight}{ArrowRight}{ArrowRight}{ArrowRight}" +
        "{ArrowRight}{ArrowRight}{ArrowRight}{ArrowRight}{ArrowRight}" +
        "{ArrowRight}{ArrowRight}{/Shift}",
    );

    await userEvent.keyboard("{Meta>}f{/Meta}");

    const input = await screen.findByRole("searchbox", {
      name: "Find in file…",
    });
    expect(input).toHaveValue("sharedTarget");
    expect(screen.getByText("1 / 1")).toBeInTheDocument();
  });

  it("closes on Escape and returns focus to the editor", async () => {    const { container } = render(
      <CodeFileEditor
        value={"alpha\nbeta\n"}
        fileName="alpha.ts"
        onChange={() => {}}
        ariaLabel="Edit alpha.ts"
        findLabels={findLabels}
      />,
    );

    const content = container.querySelector(".cm-content");
    await waitFor(() => expect(content).not.toBeNull());
    (content as HTMLElement).focus();
    await userEvent.keyboard("{Meta>}f{/Meta}");

    const input = await screen.findByRole("searchbox", {
      name: "Find in file…",
    });
    await userEvent.type(input, "{Escape}");

    expect(screen.queryByTestId("code-find-bar")).not.toBeInTheDocument();
    await waitFor(() =>
      expect(document.activeElement).toBe(container.querySelector(".cm-content")),
    );
  });

  it("cancels its delayed re-measures on unmount", async () => {
    const setSpy = vi.spyOn(window, "setTimeout");
    const clearSpy = vi.spyOn(window, "clearTimeout");

    const { unmount } = render(
      <CodeFileEditor
        value={"alpha\n"}
        fileName="alpha.ts"
        onChange={() => {}}
        ariaLabel="Edit alpha.ts"
        findLabels={findLabels}
      />,
    );

    // 挂载后由 rAF 排入两次延迟重测（50ms / 250ms）。
    await waitFor(() =>
      expect(
        setSpy.mock.calls.filter((call) => call[1] === 50 || call[1] === 250)
          .length,
      ).toBe(2),
    );
    const deferred = setSpy.mock.calls
      .map((call, index) => ({
        delay: call[1],
        id: setSpy.mock.results[index]?.value as number | undefined,
      }))
      .filter((entry) => entry.delay === 50 || entry.delay === 250);

    unmount();

    deferred.forEach((entry) => expect(clearSpy).toHaveBeenCalledWith(entry.id));
  });
});
