/**
 * @vitest-environment jsdom
 *
 * Error/breakdown end-of-turn markers render as the inline error row with
 * Retry, never as a Continue hint chip. User Stop keeps its hint chip.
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
  onContinueInterrupted = vi.fn(),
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
      onContinueInterrupted={onContinueInterrupted}
    />,
  );
  return { ...utils, onRetryTurnError, onContinueInterrupted };
}

describe("ConversationThread end-of-turn error rows", () => {
  it("renders host_exit after a partial answer as the error row with Retry", () => {
    const hostExit: ChatMessage = {
      id: "host-exit",
      role: "tool",
      content: "turn_cancelled|host_exit",
      marker: "turn_cancelled",
      toolStatus: "host_exit",
      isError: true,
    };
    const { container, getByRole, onRetryTurnError, onContinueInterrupted } =
      renderThread([
        { id: "u1", role: "user", content: "fix it" },
        { id: "a1", role: "assistant", content: "Started the fix." },
        hostExit,
      ]);

    expect(container.querySelector('[data-testid="end-of-turn"]')).toBeNull();
    expect(
      container.querySelector('[data-testid="chat-turn-error"]'),
    ).not.toBeNull();
    expect(
      container.textContent,
    ).toContain("App restarted — this turn did not finish");
    expect(
      container.querySelectorAll(".lobe-chat-error__actions button"),
    ).toHaveLength(1);

    fireEvent.click(getByRole("button", { name: "Retry" }));
    expect(onRetryTurnError).toHaveBeenCalledTimes(1);
    expect(onRetryTurnError).toHaveBeenCalledWith(hostExit);
    expect(onContinueInterrupted).not.toHaveBeenCalled();
  });

  it("keeps the user_stop Continue chip without an error row", () => {
    const { container, getByRole, onContinueInterrupted } = renderThread([
      { id: "u1", role: "user", content: "fix it" },
      { id: "a1", role: "assistant", content: "Partial reply." },
      {
        id: "stop-1",
        role: "tool",
        content: "turn_end|user_stop",
        marker: "turn_end",
        toolStatus: "user_stop",
      },
    ]);

    expect(
      container.querySelector('[data-testid="chat-turn-error"]'),
    ).toBeNull();
    const chip = container.querySelector('[data-testid="end-of-turn"]');
    expect(chip).not.toBeNull();
    expect(chip!.querySelector(".lobe-end-turn__continue")).not.toBeNull();

    fireEvent.click(getByRole("button", { name: "Continue" }));
    expect(onContinueInterrupted).toHaveBeenCalledWith("user_stop");
  });
});
