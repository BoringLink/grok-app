import { describe, expect, it } from "vitest";
import { displayMessageSegments } from "./segments";
import { buildAssistantTimeline } from "../timelinePhases";
import type { ChatMessage } from "./types";

function assistantWithThoughtAndTool(): ChatMessage {
  return {
    id: "a1",
    role: "assistant",
    content: "Answer",
    thought: "Secret reasoning",
    segments: [
      { kind: "thought", text: "Secret reasoning" },
      {
        kind: "tool",
        toolCallId: "t1",
        title: "Read file",
        status: "completed",
      },
      { kind: "content", text: "Answer" },
    ],
  };
}

describe("displayMessageSegments", () => {
  it("keeps thought segments when thinking is visible", () => {
    const segs = displayMessageSegments(assistantWithThoughtAndTool(), false);
    expect(segs.map((s) => s.kind)).toEqual(["thought", "tool", "content"]);
  });

  it("drops thought segments when thinking is hidden", () => {
    const m = assistantWithThoughtAndTool();
    const segs = displayMessageSegments(m, true);
    expect(segs.map((s) => s.kind)).toEqual(["tool", "content"]);

    const units = buildAssistantTimeline(segs, { streaming: false });
    expect(units.some((u) => u.kind === "thought" || u.kind === "thought-group")).toBe(
      false,
    );
    for (const unit of units) {
      if (unit.kind === "phase") {
        expect(unit.items.some((item) => item.kind === "thought")).toBe(false);
        expect(unit.thoughts).toEqual([]);
      }
    }
    // Content survived untouched.
    expect(
      units.some((u) => u.kind === "content" && u.text === "Answer"),
    ).toBe(true);
  });

  it("drops legacy thought fields when thinking is hidden", () => {
    const legacy: ChatMessage = {
      id: "a2",
      role: "assistant",
      content: "Final",
      thought: "Legacy reasoning",
      thoughtPhases: ["Legacy reasoning"],
    };
    expect(displayMessageSegments(legacy, false).map((s) => s.kind)).toEqual([
      "thought",
      "content",
    ]);
    expect(displayMessageSegments(legacy, true).map((s) => s.kind)).toEqual([
      "content",
    ]);
  });
});
