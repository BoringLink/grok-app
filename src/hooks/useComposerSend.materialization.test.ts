/**
 * @vitest-environment jsdom
 */
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createT } from "@/i18n";
import * as api from "@/lib/api";
import {
  IDLE_SNAPSHOT,
  type ChatMessage,
  type SessionSnapshot,
} from "@/lib/session";
import { queueSessionKey } from "@/lib/sendQueue";
import { migrateDraftSendClaim } from "@/lib/sendQueue";
import type { SessionLiveMap } from "@/lib/sessionLiveStore";
import type {
  ComposerSendHost,
  ExecuteSendOpts,
} from "@/hooks/useComposerSend";
import { useComposerSend } from "./useComposerSend";

function createHarness(opts?: {
  ensureConnected?: (
    options: Parameters<ComposerSendHost["ensureConnected"]>[0],
  ) => Promise<string | null>;
  pendingSessionId?: string | null;
}) {
  let sessionState: SessionSnapshot = { ...IDLE_SNAPSHOT };
  let messagesState: ChatMessage[] = [];
  let liveHostState: SessionSnapshot = { ...IDLE_SNAPSHOT };
  let liveMapState: SessionLiveMap = {};
  let draftState = "";
  const viewingSessionIdRef = { current: null as string | null };
  const liveHostRef = { current: liveHostState };
  const messagesBySessionRef = { current: new Map<string, ChatMessage[]>() };
  const sendInFlightRef = { current: false };
  const sendInFlightBySessionRef = { current: new Set<string>() };
  const sendEpochRef = { current: 0 };
  const sendEpochBySessionRef = { current: new Map<string, number>() };
  const rememberPendingSession = vi.fn();
  const clearPendingSession = vi.fn();
  const clearDraftWorktree = vi.fn();
  const setLocalError = vi.fn();
  const setSession: ComposerSendHost["setSession"] = (next) => {
    sessionState =
      typeof next === "function" ? next(sessionState) : next;
    host.session = sessionState;
  };
  const setMessages: ComposerSendHost["setMessages"] = (next) => {
    messagesState =
      typeof next === "function" ? next(messagesState) : next;
  };
  const setLiveHost: ComposerSendHost["setLiveHost"] = (next) => {
    liveHostState =
      typeof next === "function" ? next(liveHostState) : next;
    liveHostRef.current = liveHostState;
  };
  const setLiveMap: ComposerSendHost["setLiveMap"] = (next) => {
    liveMapState = typeof next === "function" ? next(liveMapState) : next;
  };
  const setDraft: ComposerSendHost["setDraft"] = (next) => {
    draftState = typeof next === "function" ? next(draftState) : next;
  };
  const patchSessionMessages: ComposerSendHost["patchSessionMessages"] = (
    targetSessionId,
    reduce,
  ) => {
    if (!targetSessionId) return;
    const base = messagesBySessionRef.current.get(targetSessionId) ?? [];
    const next = reduce(base);
    messagesBySessionRef.current.set(targetSessionId, next);
    if (viewingSessionIdRef.current === targetSessionId) {
      messagesState = next;
    }
  };
  const ensureConnected = vi.fn<
    ComposerSendHost["ensureConnected"]
  >(async (forceOrOpts) => {
    if (opts?.ensureConnected) return opts.ensureConnected(forceOrOpts);
    return null;
  });
  const noop = () => {};
  const host = {
    tr: createT("en"),
    session: sessionState,
    sessions: [],
    activeProject: null,
    connecting: false,
    goalMode: false,
    attachments: [],
    chatAttachments: [],
    quotes: [],
    skillInfos: [],
    editSubmitting: false,
    editingUserMessageId: null,
    isPlaceholderTitle: () => true,
    isSecondaryWindowRef: { current: false },
    viewingSessionIdRef,
    composerInputRef: { current: null },
    liveHostRef,
    messagesBySessionRef,
    sessionJsonSchemaRef: { current: null },
    automationSetupDraftRef: { current: false },
    automationSetupSessionsRef: { current: new Set<string>() },
    sendInFlightRef,
    sendInFlightBySessionRef,
    sendEpochRef,
    sendEpochBySessionRef,
    turnStartedAtBySessionRef: { current: new Map<string, number>() },
    effortApplyRef: { current: Promise.resolve() },
    promptHistoryIndexRef: { current: null },
    quotesRef: { current: [] },
    attachmentsRef: { current: [] },
    sendQueueRef: {
      current: {
        migrateDraft: vi.fn(),
        releaseFlushHold: vi.fn(),
        enqueue: vi.fn(),
      },
    },
    showToastRef: { current: vi.fn() },
    sendRef: { current: null },
    executeSendFromQueueRef: { current: async () => false },
    executeSendLatestRef: { current: async () => false },
    claimSendForSession: (sessionId: string | null | undefined) => {
      const key = queueSessionKey(sessionId);
      if (sendInFlightBySessionRef.current.has(key)) return false;
      sendInFlightBySessionRef.current.add(key);
      sendInFlightRef.current = sendInFlightBySessionRef.current.size > 0;
      return true;
    },
    clearStopLatch: noop,
    currentViewFocus: () => ({
      sessionId: viewingSessionIdRef.current,
      epoch: 0,
    }),
    patchSessionMessages,
    ensureConnected,
    getNewSessionWorktreeOption: () => ({
      createWorktree: false,
      draftWorktree: null,
      pendingSessionId: opts?.pendingSessionId ?? null,
    }),
    clearDraftWorktree,
    rememberPendingSession,
    clearPendingSession,
    getDraft: () => draftState,
    requestComposerFocus: noop,
    openWorkflowsSettings: noop,
    onContextSlash: noop,
    applySessionTitle: noop,
    restartTurnClock: noop,
    syncViewedTurnClock: noop,
    setLocalError,
    setSession,
    setMessages,
    setLiveHost,
    setLiveMap,
    setDraft,
    setQuotes: noop,
    setAttachments: noop,
    setChatAttachments: noop,
    setAttachChatOpen: noop,
    setSlashQuery: noop,
    setPromptHistoryIndex: noop,
    setPromptHistoryOpen: noop,
    setPromptHistoryFilter: noop,
    setPromptHistoryActive: noop,
    setPromptHistoryFocusFilter: noop,
    setPromptHistoryScope: noop,
    setEditingUserMessageId: noop,
    setEditAttachments: noop,
    setRetryStatus: noop,
    setRecentPromptHistory: noop,
    setAppDialog: noop,
  } as unknown as ComposerSendHost;
  host.viewingSessionIdRef = viewingSessionIdRef;
  host.liveHostRef = liveHostRef;
  host.sendQueueRef = {
    current: {
      migrateDraft: vi.fn(),
      releaseFlushHold: vi.fn(),
      enqueue: vi.fn(),
    },
  };

  const { result } = renderHook(() => useComposerSend(host));
  return {
    result,
    host,
    ensureConnected,
    rememberPendingSession,
    clearPendingSession,
    setLocalError,
    get session() {
      return sessionState;
    },
    get messages() {
      return messagesState;
    },
    get liveHost() {
      return liveHostState;
    },
    get liveMap() {
      return liveMapState;
    },
    get draft() {
      return draftState;
    },
    viewingSessionIdRef,
    liveHostRef,
    messagesBySessionRef,
    sendInFlightRef,
    sendInFlightBySessionRef,
    sendEpochBySessionRef,
    patchSessionMessages,
  };
}

/**
 * Mirrors the parts of `useSessionConnect` a draft first send performs:
 * session created → claim migrated → messages moved → view adopted →
 * `onSessionMaterialized` reported. Returns before connect finishes so tests
 * can choose how the first send fails.
 */
function materializeDraftSession(
  h: ReturnType<typeof createHarness>,
  options: Parameters<ComposerSendHost["ensureConnected"]>[0],
  sessionId = "session-new",
) {
  const connectOpts = typeof options === "object" && options ? options : {};
  migrateDraftSendClaim(
    h.sendInFlightBySessionRef.current,
    h.sendEpochBySessionRef.current,
    sessionId,
  );
  const draftMsgs = h.messagesBySessionRef.current.get("__draft__");
  if (draftMsgs?.length) {
    h.messagesBySessionRef.current.set(sessionId, draftMsgs);
    h.messagesBySessionRef.current.delete("__draft__");
  }
  h.viewingSessionIdRef.current = sessionId;
  h.host.setSession((prev) => ({
    ...prev,
    sessionId,
    title: "New chat",
  }));
  connectOpts.onSessionMaterialized?.(sessionId);
  connectOpts.onSessionRetained?.(sessionId);
}

describe("useComposerSend materialized first-send failures", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("rolls back optimistic rows, state and claim when connect fails after materializing", async () => {
    const h = createHarness({
      ensureConnected: async (options) => {
        materializeDraftSession(h, options);
        return null;
      },
    });

    let sent = true;
    await act(async () => {
      sent = await h.result.current.executeSend({
        storedDisplay: "add a smoke page",
        att: [],
        goalMode: false,
      });
    });

    expect(sent).toBe(false);
    expect(h.messages).toEqual([]);
    expect(h.messagesBySessionRef.current.get("session-new") ?? []).toEqual([]);
    expect(h.session.state).toBe("idle");
    expect(h.liveHost.state).not.toBe("streaming");
    expect(h.sendInFlightBySessionRef.current.size).toBe(0);
    expect(h.sendInFlightRef.current).toBe(false);
    expect(h.rememberPendingSession).toHaveBeenCalledWith("session-new");
    // The migrated claim must not wedge later sends on the new chat.
    expect(h.host.claimSendForSession("session-new")).toBe(true);
  });

  it("keeps the host auth error and clears the materialized optimistic rows", async () => {
    const h = createHarness({
      ensureConnected: async (options) => {
        materializeDraftSession(h, options);
        const disconnected: SessionSnapshot = {
          ...IDLE_SNAPSHOT,
          sessionId: "session-new",
          state: "disconnected",
          lastError: { code: "AUTH_FAILED", message: "not signed in" },
        };
        h.host.setLiveHost(disconnected);
        h.host.setSession(disconnected);
        return null;
      },
    });

    await act(async () => {
      await h.result.current.executeSend({
        storedDisplay: "add a smoke page",
        att: [],
        goalMode: false,
      });
    });

    expect(h.messages).toEqual([]);
    expect(h.messagesBySessionRef.current.get("session-new") ?? []).toEqual([]);
    expect(h.session.state).toBe("disconnected");
    expect(h.session.lastError?.code).toBe("AUTH_FAILED");
    expect(h.sendInFlightBySessionRef.current.size).toBe(0);
  });

  it("rolls back to ready when sessionSend rejects after a connected materialize", async () => {
    vi.spyOn(api, "sessionSend").mockRejectedValue(new Error("host refused"));
    const h = createHarness({
      ensureConnected: async (options) => {
        materializeDraftSession(h, options);
        const ready: SessionSnapshot = {
          ...IDLE_SNAPSHOT,
          sessionId: "session-new",
          state: "ready",
        };
        h.host.setLiveHost(ready);
        h.host.setSession(ready);
        return "session-new";
      },
    });

    await act(async () => {
      await h.result.current.executeSend({
        storedDisplay: "add a smoke page",
        att: [],
        goalMode: false,
      });
    });

    expect(h.messages).toEqual([]);
    expect(h.messagesBySessionRef.current.get("session-new") ?? []).toEqual([]);
    expect(h.session.state).toBe("ready");
    expect(h.liveHost.state).toBe("ready");
    expect(h.liveMap["session-new"]?.state).toBe("ready");
    expect(h.setLocalError).toHaveBeenCalledWith(
      expect.stringContaining("host refused"),
    );
    expect(h.sendInFlightBySessionRef.current.size).toBe(0);
    expect(h.host.claimSendForSession("session-new")).toBe(true);
  });

  it("restores the composer draft when the materialized send fails", async () => {
    const h = createHarness({
      ensureConnected: async (options) => {
        materializeDraftSession(h, options);
        return null;
      },
    });
    // Simulate the composer holding the first prompt when send() runs.
    h.host.setDraft("first prompt");

    await act(async () => {
      await h.result.current.send();
    });

    expect(h.draft).toBe("first prompt");
    expect(h.messages).toEqual([]);
    expect(h.session.state).toBe("idle");
    expect(h.sendInFlightBySessionRef.current.size).toBe(0);
  });

  it("rolls back a retried draft send that reuses a pending session when connect fails", async () => {
    const h = createHarness({
      pendingSessionId: "session-new",
      ensureConnected: async (options) => {
        const connectOpts = typeof options === "object" && options ? options : {};
        expect(connectOpts.pendingSessionId).toBe("session-new");
        // Reusing an existing pending session: no create block, so only the
        // materialized callback runs (not retained).
        connectOpts.onSessionMaterialized?.("session-new");
        return null;
      },
    });

    await act(async () => {
      await h.result.current.executeSend({
        storedDisplay: "retry same chat",
        att: [],
        goalMode: false,
      });
    });

    expect(h.ensureConnected).toHaveBeenCalledWith(
      expect.objectContaining({ pendingSessionId: "session-new" }),
    );
    expect(h.messages).toEqual([]);
    expect(h.messagesBySessionRef.current.get("session-new") ?? []).toEqual([]);
    expect(h.session.state).toBe("idle");
    expect(h.sendInFlightBySessionRef.current.size).toBe(0);
    expect(h.host.claimSendForSession("session-new")).toBe(true);
  });

  it("rolls back a pending-session retry when sessionSend rejects after connect", async () => {
    vi.spyOn(api, "sessionSend").mockRejectedValue(new Error("host refused"));
    const h = createHarness({
      pendingSessionId: "session-new",
      ensureConnected: async (options) => {
        const connectOpts = typeof options === "object" && options ? options : {};
        connectOpts.onSessionMaterialized?.("session-new");
        const ready: SessionSnapshot = {
          ...IDLE_SNAPSHOT,
          sessionId: "session-new",
          state: "ready",
        };
        h.viewingSessionIdRef.current = "session-new";
        h.host.setSession(ready);
        h.host.setLiveHost(ready);
        return "session-new";
      },
    });

    await act(async () => {
      await h.result.current.executeSend({
        storedDisplay: "retry same chat",
        att: [],
        goalMode: false,
      });
    });

    expect(h.messages).toEqual([]);
    expect(h.messagesBySessionRef.current.get("session-new") ?? []).toEqual([]);
    expect(h.session.state).toBe("ready");
    expect(h.liveHost.state).toBe("ready");
    expect(h.liveMap["session-new"]?.state).toBe("ready");
    expect(h.setLocalError).toHaveBeenCalledWith(
      expect.stringContaining("host refused"),
    );
    expect(h.sendInFlightBySessionRef.current.size).toBe(0);
    expect(h.host.claimSendForSession("session-new")).toBe(true);
  });

  it("keeps liveMap disconnected when cold reconnect fails after a not-live send", async () => {
    vi.spyOn(api, "sessionSend").mockRejectedValue(
      new Error(
        "CONNECT_FAILED: chat session-new has no live agent process — reconnect and retry",
      ),
    );
    let calls = 0;
    const h = createHarness({
      ensureConnected: async (options) => {
        calls += 1;
        const connectOpts = typeof options === "object" && options ? options : {};
        if (calls === 1) {
          materializeDraftSession(h, connectOpts);
          const ready: SessionSnapshot = {
            ...IDLE_SNAPSHOT,
            sessionId: "session-new",
            state: "ready",
          };
          h.viewingSessionIdRef.current = "session-new";
          h.host.setSession(ready);
          h.host.setLiveHost(ready);
          return "session-new";
        }
        const disconnected: SessionSnapshot = {
          ...IDLE_SNAPSHOT,
          sessionId: "session-new",
          state: "disconnected",
          lastError: { code: "CONNECT_FAILED", message: "reconnect failed" },
        };
        h.host.setLiveHost(disconnected);
        h.host.setSession(disconnected);
        return null;
      },
    });

    await act(async () => {
      await h.result.current.executeSend({
        storedDisplay: "add a smoke page",
        att: [],
        goalMode: false,
      });
    });

    expect(h.messages).toEqual([]);
    expect(h.liveMap["session-new"]?.state).toBe("disconnected");
    expect(h.session.state).toBe("disconnected");
    expect(h.liveHost.state).toBe("disconnected");
    expect(h.sendInFlightBySessionRef.current.size).toBe(0);
  });

  it("rolls back a draft send that fails before materialization", async () => {
    const h = createHarness({
      ensureConnected: async () => null,
    });

    await act(async () => {
      await h.result.current.executeSend({
        storedDisplay: "never left",
        att: [],
        goalMode: false,
      } satisfies ExecuteSendOpts);
    });

    expect(h.messages).toEqual([]);
    expect(h.session.state).toBe("idle");
    expect(h.liveHost.state).not.toBe("streaming");
    expect(h.sendInFlightBySessionRef.current.size).toBe(0);
  });
});
