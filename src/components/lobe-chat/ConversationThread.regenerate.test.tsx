/**
 * @vitest-environment jsdom
 *
 * Regenerate stays a single click target on every surface — completed reply,
 * turn-error notice, and user-stopped turn. The model always comes from the
 * composer, so none of these rows may grow a model quick-pick chevron back.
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
  onRegenerateAssistant = vi.fn(),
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
      onRegenerateAssistant={onRegenerateAssistant}
      onRetryTurnError={onRetryTurnError}
      onContinueInterrupted={() => {}}
    />,
  );
  return { ...utils, onRegenerateAssistant, onRetryTurnError };
}

describe("ConversationThread regenerate surfaces", () => {
  it("renders one retry action on a turn-error notice", () => {
    const error: ChatMessage = {
      id: "e1",
      role: "assistant",
      content: "Request failed.",
      isError: true,
    };
    const { container, getByRole, onRetryTurnError } = renderThread([
      { id: "u1", role: "user", content: "hi" },
      error,
    ]);

    const notice = container.querySelector(".lobe-chat-error__actions");
    expect(notice).not.toBeNull();
    expect(notice!.querySelectorAll("button")).toHaveLength(1);
    expect(container.querySelector(".lobe-chat-regen")).toBeNull();
    expect(container.querySelector(".lobe-chat-regen__chevron")).toBeNull();

    fireEvent.click(getByRole("button", { name: "Retry" }));
    expect(onRetryTurnError).toHaveBeenCalledTimes(1);
    expect(onRetryTurnError).toHaveBeenCalledWith(error);
  });

  it("renders one regenerate action plus a plain continue after a user stop", () => {
    const assistant: ChatMessage = {
      id: "a1",
      role: "assistant",
      content: "Partial reply.",
    };
    const { container, getByRole, onRegenerateAssistant } = renderThread([
      { id: "u1", role: "user", content: "hi" },
      assistant,
      {
        id: "stop-1",
        role: "tool",
        content: "turn_cancelled|user_stop",
        marker: "turn_cancelled",
      },
    ]);

    const chip = container.querySelector('[data-testid="end-of-turn"]');
    expect(chip).not.toBeNull();
    expect(chip!.querySelectorAll("button")).toHaveLength(1);
    expect(chip!.querySelector(".lobe-chat-regen__chevron")).toBeNull();

    expect(
      container.querySelectorAll('button[aria-label="Regenerate"]'),
    ).toHaveLength(1);
    expect(container.querySelector(".lobe-chat-regen")).toBeNull();

    fireEvent.click(getByRole("button", { name: "Regenerate" }));
    expect(onRegenerateAssistant).toHaveBeenCalledTimes(1);
    expect(onRegenerateAssistant.mock.calls[0][0]).toMatchObject({
      id: "a1",
      role: "assistant",
    });
  });
});
