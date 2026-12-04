import { describe, expect, it } from "vitest";
import {
  back,
  canGoBack,
  canGoForward,
  createNavigationHistory,
  currentLocation,
  forward,
  NAV_HISTORY_LIMIT,
  pushLocation,
} from "./navigation";

const a = { path: "src/a.ts", line: 1, column: 1 };
const b = { path: "src/b.ts", line: 10, column: 5 };
const c = { path: "src/c.ts", line: 3, column: 2 };

describe("navigation history", () => {
  it("starts empty with no current entry", () => {
    const state = createNavigationHistory();

    expect(state.entries).toEqual([]);
    expect(currentLocation(state)).toBeNull();
    expect(canGoBack(state)).toBe(false);
    expect(canGoForward(state)).toBe(false);
  });

  it("pushes locations and walks back and forward", () => {
    let state = pushLocation(createNavigationHistory(), a);
    state = pushLocation(state, b);

    expect(currentLocation(state)).toEqual(b);
    expect(canGoBack(state)).toBe(true);

    state = back(state);
    expect(currentLocation(state)).toEqual(a);
    expect(canGoForward(state)).toBe(true);

    state = forward(state);
    expect(currentLocation(state)).toEqual(b);
  });

  it("ignores a push of the location already on screen", () => {
    const state = pushLocation(pushLocation(createNavigationHistory(), a), a);

    expect(state.entries).toHaveLength(1);
  });

  it("truncates the forward branch on a new push", () => {
    let state = createNavigationHistory();
    state = pushLocation(state, a);
    state = pushLocation(state, b);
    state = back(state);

    state = pushLocation(state, c);

    expect(state.entries).toEqual([a, c]);
    expect(canGoForward(state)).toBe(false);
  });

  it(`caps the history at ${NAV_HISTORY_LIMIT} entries`, () => {
    let state = createNavigationHistory();
    for (let index = 0; index < NAV_HISTORY_LIMIT + 5; index += 1) {
      state = pushLocation(state, { path: `src/${index}.ts`, line: 1, column: 1 });
    }

    expect(state.entries).toHaveLength(NAV_HISTORY_LIMIT);
    expect(state.index).toBe(NAV_HISTORY_LIMIT - 1);
    expect(currentLocation(state)?.path).toBe(`src/${NAV_HISTORY_LIMIT + 4}.ts`);
    expect(state.entries[0]?.path).toBe("src/5.ts");
  });

  it("does not mutate the previous state object", () => {
    const initial = createNavigationHistory();
    const next = pushLocation(initial, a);

    expect(initial.entries).toEqual([]);
    expect(initial.index).toBe(-1);
    expect(next).not.toBe(initial);
  });

  it("stops at both ends", () => {
    const state = pushLocation(createNavigationHistory(), a);

    expect(back(state)).toEqual(state);
    expect(forward(state)).toEqual(state);
  });
});
