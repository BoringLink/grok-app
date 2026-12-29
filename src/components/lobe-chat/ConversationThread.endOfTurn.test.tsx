/**
 * @vitest-environment jsdom
 *
 * Every end-of-turn marker (user_stop, stall, host_exit, cancelled, …) renders
 * as the inline error row with Retry, never as the removed hint chip.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/react";
import "@/test/jsdomStubs";
import { ConversationThread } from "./ConversationThread";
import type { ChatMessage } from "@/lib/session";

afterEach(() => {
  cleanup();
});

const attachLabels = {
  open: "Open",
  reveal: "Reveal",
  copyPath: "Copy path",
  copyImage: "Copy image",
  addToComposer: "Add to composer",
  remove: "Remove",
};

function renderThread(
  messages: ChatMessage[],
  onRetryTurnError = vi.fn(),
) {
  const utils = render(
    <ConversationThread
      locale="en"
      messages={messages}
      sessionState="ready"
      sessionKey="test-session"
      attachLabels={attachLabels}
      canRegenerate
      onRegenerateAssistant={() => {}}
      onRetryTurnError={onRetryTurnError}
    />,
  );
  return { ...utils, onRetryTurnError };
}

describe("ConversationThread end-of-turn rows", () => {
  it("renders host_exit after a partial answer as the error row with Retry", () => {
    const hostExit: ChatMessage = {
      id: "host-exit",
      role: "tool",
      content: "turn_cancelled|host_exit",
      marker: "turn_cancelled",
      toolStatus: "host_exit",
      isError: true,
    };
    const { container, getByRole, onRetryTurnError } = renderThread([
      { id: "u1", role: "user", content: "fix it" },
      { id: "a1", role: "assistant", content: "Started the fix." },
      hostExit,
    ]);

    expect(container.querySelector('[data-testid="end-of-turn"]')).toBeNull();
    expect(
      container.querySelector('[data-testid="chat-turn-error"]'),
    ).not.toBeNull();
    expect(container.textContent).toContain(
      "App restarted before the response finished",
    );
    expect(
      container.querySelectorAll(".lobe-chat-error__actions button"),
    ).toHaveLength(1);

    fireEvent.click(getByRole("button", { name: "Retry" }));
    expect(onRetryTurnError).toHaveBeenCalledTimes(1);
    expect(onRetryTurnError).toHaveBeenCalledWith(hostExit);
  });

  it("renders user_stop in the error row and fires Retry instead of Continue", () => {
    const stopRow: ChatMessage = {
      id: "stop-1",
      role: "tool",
      content: "turn_end|user_stop",
      marker: "turn_end",
      toolStatus: "user_stop",
    };
    const { container, getByRole, onRetryTurnError } = renderThread([
      { id: "u1", role: "user", content: "fix it" },
      { id: "a1", role: "assistant", content: "Partial reply." },
      stopRow,
    ]);

    expect(container.querySelector('[data-testid="end-of-turn"]')).toBeNull();
    const notice = container.querySelector('[data-testid="chat-turn-error"]');
    expect(notice).not.toBeNull();
    expect(notice!.textContent).toContain("You stopped this response");
    expect(
      container.querySelectorAll(".lobe-chat-error__actions button"),
    ).toHaveLength(1);
    expect(getByRole("button", { name: "Retry" })).toBeTruthy();

    fireEvent.click(getByRole("button", { name: "Retry" }));
    expect(onRetryTurnError).toHaveBeenCalledTimes(1);
    expect(onRetryTurnError).toHaveBeenCalledWith(stopRow);
  });

  it("renders non-error end reasons (cancelled, stall, recycle) as error rows", () => {
    const rows: ChatMessage[] = [
      {
        id: "r1",
        role: "tool",
        content: "turn_cancelled|cancelled",
        marker: "turn_cancelled",
        toolStatus: "cancelled",
      },
      {
        id: "r2",
        role: "tool",
        content: "turn_end|stall",
        marker: "turn_end",
        toolStatus: "stall",
      },
      {
        id: "r3",
        role: "tool",
        content: "turn_cancelled|cli_upgrade",
        marker: "turn_cancelled",
        toolStatus: "cli_upgrade",
      },
    ];
    const { container } = renderThread([
      { id: "u1", role: "user", content: "fix it" },
      ...rows,
    ]);

    expect(container.querySelector('[data-testid="end-of-turn"]')).toBeNull();
    expect(
      container.querySelectorAll('[data-testid="chat-turn-error"]'),
    ).toHaveLength(3);
    // Only the latest end-of-turn row in the active turn owns Retry.
    expect(
      container.querySelectorAll(".lobe-chat-error__actions button"),
    ).toHaveLength(1);
  });

  it("hides Retry on a stopped turn once a newer user turn exists", () => {
    const { container } = renderThread([
      { id: "u1", role: "user", content: "first" },
      {
        id: "stop-1",
        role: "tool",
        content: "turn_cancelled|user_stop",
        marker: "turn_cancelled",
        toolStatus: "user_stop",
      },
      { id: "u2", role: "user", content: "second" },
      { id: "a2", role: "assistant", content: "Done." },
    ]);

    const notice = container.querySelector('[data-testid="chat-turn-error"]');
    expect(notice).not.toBeNull();
    expect(notice!.textContent).toContain("You stopped this response");
    expect(notice!.querySelector("button")).toBeNull();
  });
});
