import { describe, expect, it } from "vitest";
import {
  buildContinueAfterErrorPrompt,
  buildContinueAfterStopPrompt,
  buildContinueAgentPrompt,
  buildRetryAfterErrorPrompt,
  isContinuableEndReason,
  latestContinuableEndMessageId,
} from "./continueInterruptedTurn";

describe("continueInterruptedTurn", () => {
  it("includes the pending command in a fence", () => {
    const text = buildContinueAgentPrompt({
      command: "git rev-parse master origin/master HEAD",
      title: "List commits to merge into hzh/dev",
      toolName: "run_terminal_command",
    });
    expect(text).toContain("git rev-parse master origin/master HEAD");
    expect(text).toContain("run_terminal_command");
    expect(text).toContain("```");
    expect(text).toMatch(/interrupted when the app host process restarted/i);
    expect(text).not.toMatch(/^继续上次中断的任务$/);
  });

  it("still asks to resume when the command is missing", () => {
    const text = buildContinueAgentPrompt({});
    expect(text).toMatch(/command is not available/i);
    expect(text).not.toContain("```");
  });

  it("keeps only user_stop on the Continue chip", () => {
    expect(isContinuableEndReason("user_stop")).toBe(true);
    expect(isContinuableEndReason("host_exit")).toBe(false);
    expect(isContinuableEndReason("agent_exit")).toBe(false);
    expect(isContinuableEndReason("process_exit")).toBe(false);
    expect(isContinuableEndReason("host")).toBe(false);
    expect(isContinuableEndReason("stall")).toBe(false);
    expect(isContinuableEndReason("cancelled")).toBe(false);
  });

  it("builds the error-row Retry prompt from the interrupt context on restart", () => {
    const restart = buildRetryAfterErrorPrompt({
      reason: "host_exit",
      interruptContext: {
        command: "pnpm test",
        title: "tests",
        toolName: "shell",
      },
    });
    expect(restart).toMatch(/host process restarted/i);
    expect(restart).toContain("pnpm test");

    const error = buildRetryAfterErrorPrompt({ reason: "error" });
    expect(error).toMatch(/stopped with an error/i);
    expect(error).not.toMatch(/host process restarted/i);
  });

  it("does not tell the agent the host restarted after a user stop", () => {
    const text = buildContinueAfterStopPrompt();
    expect(text).toMatch(/model stream was cut off/i);
    expect(text).not.toMatch(/host process restarted/i);
  });

  it("wakes the agent after an error and asks it to keep Steps consistent silently", () => {
    const text = buildContinueAfterErrorPrompt();
    expect(text).toMatch(/stopped with an error/i);
    expect(text).toMatch(/wake up and continue/i);
    expect(text).toMatch(/steps/i);
    expect(text).toMatch(/silently/i);
    expect(text).not.toMatch(/host process restarted/i);
  });
});

describe("latestContinuableEndMessageId", () => {
  it("does not mark host_exit or agent_exit chips as continuable", () => {
    expect(
      latestContinuableEndMessageId([
        { id: "u1", role: "user" },
        {
          id: "host",
          role: "tool",
          marker: "turn_cancelled",
          content: "turn_cancelled|host_exit",
          toolStatus: "host_exit",
        },
        {
          id: "agent",
          role: "tool",
          marker: "turn_cancelled",
          content: "turn_cancelled|agent_exit",
          toolStatus: "agent_exit",
        },
      ]),
    ).toBeNull();
  });

  it("ignores older chips once a later user turn exists", () => {
    const id = latestContinuableEndMessageId([
      { id: "u1", role: "user" },
      { id: "old", role: "tool", marker: "turn_cancelled", content: "turn_end|user_stop", toolStatus: "user_stop" },
      { id: "u2", role: "user" },
      { id: "a2", role: "assistant" },
    ]);
    expect(id).toBeNull();
  });

  it("returns the latest user_stop chip and drops it after a later user turn", () => {
    const before = latestContinuableEndMessageId([
      { id: "u1", role: "user" },
      { id: "stop", role: "tool", marker: "turn_end", content: "turn_end|user_stop", toolStatus: "user_stop" },
    ]);
    expect(before).toBe("stop");
    const after = latestContinuableEndMessageId([
      { id: "u1", role: "user" },
      { id: "stop", role: "tool", marker: "turn_end", content: "turn_end|user_stop", toolStatus: "user_stop" },
      { id: "u2", role: "user", content: "continue" },
    ]);
    expect(after).toBeNull();
  });

  it("uses the journal reason when toolStatus is only cancelled", () => {
    const id = latestContinuableEndMessageId([
      { id: "u1", role: "user" },
      {
        id: "stop",
        role: "tool",
        marker: "turn_cancelled",
        content: "turn_cancelled|user_stop",
        toolStatus: "cancelled",
      },
    ]);
    expect(id).toBe("stop");
  });

  it("does not mark a process_exit chip as continuable", () => {
    const id = latestContinuableEndMessageId([
      { id: "u1", role: "user" },
      {
        id: "exit",
        role: "tool",
        marker: "turn_end",
        toolStatus: "process_exit",
      },
    ]);
    expect(id).toBeNull();
  });

  it("does not continue a stall chip", () => {
    const id = latestContinuableEndMessageId([
      { id: "u1", role: "user" },
      {
        id: "stall",
        role: "tool",
        marker: "turn_end",
        content: "turn_end|stall",
        toolStatus: "stall",
      },
    ]);
    expect(id).toBeNull();
  });
});
