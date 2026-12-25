/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { createT } from "@/i18n";
import * as api from "@/lib/api";
import * as desktopNotify from "@/lib/desktopNotify";
import { createStopLatchState, armStopLatch } from "@/lib/stopLatch";
import type { SessionSnapshot, SessionState } from "@/lib/session";
import type { SessionLiveMap } from "@/lib/sessionLiveStore";
import { useSessionHostEvents, type SessionHostEventsCtx } from "./useSessionHostEvents";

vi.mock("@/lib/api", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api")>("@/lib/api");
  return {
    ...actual,
    isTauri: vi.fn(() => true),
    listen: vi.fn(),
    sessionGetState: vi.fn(),
    sessionMessages: vi.fn(async () => []),
    sessionResolveRelativeMedia: vi.fn(async () => []),
  };
});

vi.mock("@/lib/desktopNotify", async () => {
  const actual =
    await vi.importActual<typeof import("@/lib/desktopNotify")>("@/lib/desktopNotify");
  return {
    ...actual,
    showDesktopNotification: vi.fn(() => true),
  };
});

vi.mock("./sessionHostGateSubscriptions", () => ({
  registerGateAndMetaSubscriptions: vi.fn(),
}));

vi.mock("@/lib/sessionUnread", async () => {
  const actual =
    await vi.importActual<typeof import("@/lib/sessionUnread")>("@/lib/sessionUnread");
  return {
    ...actual,
    markUnread: vi.fn(),
  };
});

type Handler = (payload: unknown) => void;

function snapshot(sessionId: string, state: SessionState): SessionSnapshot {
  return {
    sessionId,
    state,
    lastError: null,
    streamingMessageId: state === "streaming" ? "msg-1" : null,
    backend: "grok",
    title: "Demo chat",
  };
}

function makeHarness() {
  let liveMap: SessionLiveMap = {};
  const setLiveMap = vi.fn((next: unknown) => {
    liveMap = typeof next === "function" ? next(liveMap) : next;
  });
  const ctx = makeCtx({
    setLiveMap: setLiveMap as SessionHostEventsCtx["setLiveMap"],
    liveMapRef: {
      get current() {
        return liveMap;
      },
      set current(v) {
        liveMap = v;
      },
    },
  });
  return { ctx, getLiveMap: () => liveMap };
}

function makeCtx(overrides?: Partial<SessionHostEventsCtx>): SessionHostEventsCtx {
  const tr = createT("en");
  const noop = vi.fn();
  return {
    patchSessionMessages: vi.fn((_id, reduce) =>
      reduce([]),
    ) as unknown as SessionHostEventsCtx["patchSessionMessages"],
    tryApplyAutomationFromSession: vi.fn(async () => {}),
    setLiveHost: noop,
    liveHostRef: { current: snapshot("s1", "ready") },
    setLiveMap: noop,
    liveMapRef: { current: {} },
    setSession: noop,
    setMessages: noop,
    messagesBySessionRef: { current: new Map() },
    viewingSessionIdRef: { current: "s1" },
    isSecondaryWindowRef: { current: false },
    secondaryFocusSessionIdRef: { current: null },
    openingSessionIdRef: { current: null },
    setStopLatch: noop,
    stopLatchRef: { current: createStopLatchState() },
    setLocalError: noop,
    setToast: noop,
    setSessions: noop,
    sessionsRef: { current: [] },
    projectsRef: { current: [] },
    setSessionChangesById: noop,
    setContextUsage: noop,
    setRetryStatus: noop,
    setStreamStall: noop,
    startTurnClock: noop,
    restartTurnClock: noop,
    clearTurnClock: noop,
    setRecentStallSignals: noop,
    setGoalOrchEvents: noop,
    setLastProcessLimit: noop,
    setAskUser: noop,
    setPerm: noop,
    setPlan: noop,
    setPlanFocusKey: noop,
    planBySessionRef: { current: new Map() },
    markPlanPendingBadge: noop,
    planOpenedAsideRef: { current: false },
    planCompletedRecordedRef: { current: new Set() },
    openAsidePane: noop,
    openAsidePaneRef: { current: noop },
    setResourceOpenTarget: noop,
    navigateWorkbench: noop,
    pendingAskUserBySessionRef: { current: new Map() },
    pendingPermBySessionRef: { current: new Map() },
    pendingCompactBeforeRef: { current: null },
    clearPendingGatesRef: { current: noop },
    notifyPrefsRef: { current: { notifyOnTurnDone: true, notifyOnPermission: true } },
    localeRef: { current: "en" },
    trRef: { current: tr },
    tr,
    policyRef: { current: "agent" },
    streamStallSeconds: 0,
    ...overrides,
  } as SessionHostEventsCtx;
}

describe("useSessionHostEvents turn-done notifications", () => {
  let handlers: Map<string, Handler>;
  let initialSnap: SessionSnapshot;
  let deferSnapshot: Promise<SessionSnapshot> | null;
  let resolveSnapshot: ((snap: SessionSnapshot) => void) | null;
  let prevHasFocus: () => boolean;

  beforeEach(() => {
    prevHasFocus = document.hasFocus;
    document.hasFocus = () => false;
    handlers = new Map();
    deferSnapshot = null;
    resolveSnapshot = null;
    initialSnap = { ...snapshot("s1", "idle"), sessionId: null };
    vi.mocked(api.listen).mockImplementation((async (event: string, cb: Handler) => {
      handlers.set(event, cb);
      return () => {};
    }) as unknown as typeof api.listen);
    vi.mocked(api.sessionGetState).mockImplementation(async () => {
      if (deferSnapshot) return deferSnapshot;
      return initialSnap;
    });
    vi.clearAllMocks();
    vi.mocked(desktopNotify.showDesktopNotification).mockClear();
    vi.mocked(desktopNotify.showDesktopNotification).mockReturnValue(true);
    vi.mocked(api.sessionMessages).mockResolvedValue([]);
  });

  afterEach(() => {
    cleanup();
    document.hasFocus = prevHasFocus;
  });

  async function mountHook(ctx: SessionHostEventsCtx) {
    renderHook(() => useSessionHostEvents(ctx));
    await waitFor(() => expect(handlers.has("session://state")).toBe(true));
    await waitFor(() => expect(api.sessionGetState).toHaveBeenCalled());
  }

  it("notifies on a Host turn started before mount via initial snapshot seeding", async () => {
    initialSnap = snapshot("s1", "streaming");
    await mountHook(makeCtx());

    handlers.get("session://state")!(snapshot("s1", "ready"));
    expect(desktopNotify.showDesktopNotification).toHaveBeenCalledTimes(1);
    expect(desktopNotify.showDesktopNotification).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "turn_done", sessionId: "s1" }),
    );
  });

  it("does not overwrite a newer Host streaming event with a stale snapshot", async () => {
    initialSnap = snapshot("s1", "ready");
    deferSnapshot = new Promise((resolve) => {
      resolveSnapshot = resolve;
    });
    const { ctx, getLiveMap } = makeHarness();
    await mountHook(ctx);
    await waitFor(() => expect(resolveSnapshot).not.toBeNull());

    const emit = handlers.get("session://state")!;
    emit(snapshot("s1", "streaming"));
    resolveSnapshot!(snapshot("s1", "ready"));
    await Promise.resolve();
    await Promise.resolve();

    expect(getLiveMap().s1?.state).toBe("streaming");
    emit(snapshot("s1", "ready"));
    await waitFor(() => expect(getLiveMap().s1?.state).toBe("ready"));
    await waitFor(() =>
      expect(api.sessionMessages).toHaveBeenCalledWith(
        "s1",
        expect.objectContaining({ reconcile: expect.anything() }),
      ),
    );
    expect(desktopNotify.showDesktopNotification).toHaveBeenCalledTimes(1);
  });

  it("does not let a stale streaming snapshot overwrite a newer disconnected event", async () => {
    initialSnap = snapshot("s1", "streaming");
    deferSnapshot = new Promise((resolve) => {
      resolveSnapshot = resolve;
    });
    const { ctx, getLiveMap } = makeHarness();
    await mountHook(ctx);
    await waitFor(() => expect(resolveSnapshot).not.toBeNull());

    const emit = handlers.get("session://state")!;
    emit(snapshot("s1", "disconnected"));
    resolveSnapshot!(snapshot("s1", "streaming"));
    await Promise.resolve();
    await Promise.resolve();

    expect(getLiveMap().s1?.state).not.toBe("streaming");
    expect(desktopNotify.showDesktopNotification).not.toHaveBeenCalled();
  });

  it("ignores optimistic ready without a prior Host streaming state", async () => {
    initialSnap = snapshot("s1", "ready");
    await mountHook(makeCtx());

    handlers.get("session://state")!(snapshot("s1", "ready"));
    expect(desktopNotify.showDesktopNotification).not.toHaveBeenCalled();
  });

  it("seeds an untracked background turn from Host stream tokens after remount", async () => {
    initialSnap = snapshot("s1", "idle");
    await mountHook(makeCtx());

    const stream = handlers.get("session://stream")!;
    const runtime = handlers.get("session://runtime")!;
    handlers.get("session://state")!(snapshot("s2", "ready"));
    stream({ sessionId: "s2", messageId: "m", text: "late", done: false });
    runtime(snapshot("s2", "ready"));
    expect(desktopNotify.showDesktopNotification).not.toHaveBeenCalled();

    stream({ sessionId: "bg", messageId: "m", text: "working", done: false });
    stream({ sessionId: "bg", messageId: "m", text: "", done: true });
    runtime(snapshot("bg", "ready"));
    expect(desktopNotify.showDesktopNotification).toHaveBeenCalledTimes(1);
    expect(desktopNotify.showDesktopNotification).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "turn_done", sessionId: "bg" }),
    );
  });

  it("scopes Stop suppression to the stopped session and clears it on state or runtime settle", async () => {
    initialSnap = snapshot("s1", "idle");
    const ctx = makeCtx();
    await mountHook(ctx);

    const state = handlers.get("session://state")!;
    const runtime = handlers.get("session://runtime")!;

    // An unrelated session's terminal event must not clear or trip this latch.
    ctx.stopLatchRef.current = armStopLatch(createStopLatchState(), "s2", Date.now());
    state(snapshot("s3", "streaming"));
    state(snapshot("s3", "ready"));
    expect(desktopNotify.showDesktopNotification).toHaveBeenCalledTimes(1);
    expect(ctx.stopLatchRef.current.phase).toBe("waiting");

    // Stopped session settles via session://runtime → suppressed and latch cleared.
    runtime(snapshot("s2", "ready"));
    expect(desktopNotify.showDesktopNotification).toHaveBeenCalledTimes(1);
    expect(ctx.stopLatchRef.current.phase).toBe("idle");

    // Subsequent genuine turn on the same session notifies normally.
    state(snapshot("s2", "streaming"));
    state(snapshot("s2", "ready"));
    expect(desktopNotify.showDesktopNotification).toHaveBeenCalledTimes(2);
  });
});
