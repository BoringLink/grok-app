/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import { useFindSession } from "./useFindSession";

afterEach(cleanup);

const findMatches = (query: string) => [
  { from: 0, to: query.length, text: query },
];

describe("useFindSession seeding", () => {
  it("fills a fresh session with the seed", () => {
    const { result } = renderHook(() => useFindSession(findMatches));

    act(() => result.current.openFind("sharedTarget"));

    expect(result.current.open).toBe(true);
    expect(result.current.query).toBe("sharedTarget");
    expect(result.current.matches).toHaveLength(1);
  });

  it("keeps a query the user is already editing", () => {
    const { result } = renderHook(() => useFindSession(findMatches));

    act(() => result.current.openFind());
    act(() => result.current.setQuery("beta"));
    act(() => result.current.openFind("gamma"));

    expect(result.current.query).toBe("beta");
  });

  it("seeds an open session whose query is still empty", () => {
    const { result } = renderHook(() => useFindSession(findMatches));

    act(() => result.current.openFind());
    expect(result.current.query).toBe("");

    act(() => result.current.openFind("alpha"));
    expect(result.current.query).toBe("alpha");
  });

  it("drops the seed after close so the next file starts fresh", () => {
    const { result } = renderHook(() => useFindSession(findMatches));

    act(() => result.current.openFind("alpha"));
    act(() => result.current.close());
    act(() => result.current.openFind());

    expect(result.current.open).toBe(true);
    expect(result.current.query).toBe("");
  });
});
