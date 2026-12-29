import { describe, expect, it } from "vitest";
import {
  buildContinueAfterErrorPrompt,
  buildContinueAfterStopPrompt,
  buildContinueAgentPrompt,
  buildRetryAfterErrorPrompt,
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

  it("builds a stop-specific prompt when retrying a user_stop row", () => {
    const text = buildRetryAfterErrorPrompt({ reason: "user_stop" });
    expect(text).toBe(buildContinueAfterStopPrompt());
    expect(text).not.toMatch(/stopped with an error|host process restarted/i);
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
