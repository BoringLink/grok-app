import { describe, expect, it } from "vitest";
import { isHostTurnRecovering } from "./turnRecoveryUi";

describe("isHostTurnRecovering", () => {
  it("follows the host recovering flag", () => {
    expect(isHostTurnRecovering({ recovering: true })).toBe(true);
    expect(isHostTurnRecovering({ recovering: false })).toBe(false);
    expect(isHostTurnRecovering({})).toBe(false);
    expect(isHostTurnRecovering(null)).toBe(false);
  });
});
