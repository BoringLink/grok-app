import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { codeIntelRequestAt } from "./cmExtension";

function stateOf(doc: string): EditorState {
  return EditorState.create({ doc });
}

describe("codeIntelRequestAt", () => {
  it("returns a 1-based line/column and the identifier under the offset", () => {
    const state = stateOf("const alpha = 1;\nbeta()");

    expect(codeIntelRequestAt(state, 8)).toEqual({
      line: 1,
      column: 9,
      text: "alpha",
    });
  });

  it("maps positions on later lines", () => {
    const state = stateOf("const alpha = 1;\nbeta()");

    expect(codeIntelRequestAt(state, 20)).toEqual({
      line: 2,
      column: 4,
      text: "beta",
    });
  });

  it("returns empty text outside an identifier", () => {
    const state = stateOf("()");

    expect(codeIntelRequestAt(state, 1).text).toBe("");
  });

  it("clamps offsets outside the document", () => {
    const state = stateOf("abc");

    expect(codeIntelRequestAt(state, -10)).toEqual({
      line: 1,
      column: 1,
      text: "abc",
    });
    expect(codeIntelRequestAt(state, 999).line).toBe(1);
  });
});
