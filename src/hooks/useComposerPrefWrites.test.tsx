/**
 * @vitest-environment jsdom
 */
import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/lib/api";
import type { ComposerPrefs } from "@/lib/api";
import type { MessageKey } from "@/i18n";
import { useComposerPrefWrites } from "./useComposerPrefWrites";

vi.mock("@/lib/api", () => ({
  composerPrefsSet: vi.fn(),
  isTauri: vi.fn(() => true),
}));

function prefs(permissionPolicy: string): ComposerPrefs {
  return {
    modelId: "m1",
    effort: "medium",
    permissionPolicy,
  };
}

function mountWrites(
  setPolicy = vi.fn(),
  sessionId: string | null = "session-a",
  projectId: string | null | undefined = "project-a",
  onSaved?: (projectId: string | null, prefs: ComposerPrefs) => void,
) {
  const queueRef = { current: Promise.resolve() };
  const showToast = vi.fn();
  const translate = (key: MessageKey) => key;
  const hook = renderHook(() =>
    useComposerPrefWrites({
      projectId,
      sessionId,
      queueRef,
      setPolicy,
      showToast,
      translate,
      onSaved,
    }),
  );
  return { ...hook, queueRef, showToast, setPolicy };
}

describe("useComposerPrefWrites", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.isTauri).mockReturnValue(true);
  });

  it("applies a saved preference when projectId is absent", async () => {
    vi.mocked(api.composerPrefsSet).mockResolvedValue(prefs("auto"));
    const setPolicy = vi.fn();
    const { result, queueRef } = mountWrites(setPolicy, null, undefined);

    act(() => result.current.persistPolicy("auto"));
    await act(async () => queueRef.current);

    expect(setPolicy).toHaveBeenCalledWith("auto");
  });

  it("uses the Host-effective permission returned by a successful save", async () => {
    const saved = prefs("default");
    vi.mocked(api.composerPrefsSet).mockResolvedValue(saved);
    const setPolicy = vi.fn();
    const onSaved = vi.fn();
    const { result, queueRef } = mountWrites(
      setPolicy,
      "session-a",
      "project-a",
      onSaved,
    );

    act(() => result.current.persistPolicy("bypassPermissions"));
    await act(async () => queueRef.current);

    expect(api.composerPrefsSet).toHaveBeenCalledWith(
      expect.objectContaining({ permissionPolicy: "bypassPermissions" }),
    );
    expect(setPolicy).toHaveBeenCalledWith("default");
    expect(onSaved).toHaveBeenCalledWith("project-a", saved);
  });

  it("keeps permission unchanged and reports a failed write", async () => {
    vi.mocked(api.composerPrefsSet).mockRejectedValueOnce(new Error("disk"));
    const setPolicy = vi.fn();
    const { result, queueRef, showToast } = mountWrites(setPolicy);

    act(() => result.current.persistPolicy("bypassPermissions"));
    await act(async () => queueRef.current);

    expect(setPolicy).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith(
      "error.deck.generic.problem",
      4000,
    );
  });

  it("updates local state in browser preview without a Host write", () => {
    vi.mocked(api.isTauri).mockReturnValue(false);
    const setPolicy = vi.fn();
    const { result } = mountWrites(setPolicy);

    act(() => result.current.persistPolicy("plan"));

    expect(setPolicy).toHaveBeenCalledWith("plan");
    expect(api.composerPrefsSet).not.toHaveBeenCalled();
  });
});
