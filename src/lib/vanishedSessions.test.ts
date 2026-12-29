import { describe, expect, it } from "vitest";
import {
  ARCHIVED_PURGE_NOTICE_MS,
  shouldToastArchivedPurge,
  vanishedSessionIds,
} from "./vanishedSessions";

describe("vanishedSessionIds", () => {
  it("ignores the first snapshot", () => {
    expect(vanishedSessionIds(null, ["a", "b"])).toEqual([]);
  });

  it("returns ids that left the catalog", () => {
    expect(
      vanishedSessionIds(new Set(["a", "b", "c"]), ["a", "c"]),
    ).toEqual(["b"]);
  });
});

describe("shouldToastArchivedPurge", () => {
  it("toasts a live purge event once", () => {
    expect(
      shouldToastArchivedPurge({
        count: 2,
        atMs: 100,
        nowMs: 100,
        lastToastedAtMs: 0,
        fromEvent: true,
      }),
    ).toBe(true);
    expect(
      shouldToastArchivedPurge({
        count: 2,
        atMs: 100,
        nowMs: 100,
        lastToastedAtMs: 100,
        fromEvent: true,
      }),
    ).toBe(false);
  });

  it("toasts a recent startup purge the event missed", () => {
    expect(
      shouldToastArchivedPurge({
        count: 1,
        atMs: 1_000,
        nowMs: 1_000 + ARCHIVED_PURGE_NOTICE_MS,
        lastToastedAtMs: 0,
        fromEvent: false,
      }),
    ).toBe(true);
  });

  it("skips a stale startup notice", () => {
    expect(
      shouldToastArchivedPurge({
        count: 1,
        atMs: 1_000,
        nowMs: 1_000 + ARCHIVED_PURGE_NOTICE_MS + 1,
        lastToastedAtMs: 0,
        fromEvent: false,
      }),
    ).toBe(false);
  });
});
