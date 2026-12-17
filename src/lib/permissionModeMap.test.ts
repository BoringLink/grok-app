import { describe, expect, it } from "vitest";
import {
  CLI_PERMISSION_MODES,
  alwaysApproveSpawnFlags,
  cliPermissionModeToPolicy,
  isCliPermissionMode,
  normalizePermissionMode,
  permissionModeSpawnFlags,
  policyToCliPermissionMode,
  shouldPassAlwaysApprove,
} from "./permissionModeMap";
import { PERMISSION_MODES, type PermissionModeId } from "./grokCatalog";

describe("CLI_PERMISSION_MODES", () => {
  it("lists the five CLI-aligned permissions", () => {
    expect([...CLI_PERMISSION_MODES]).toEqual([
      "default",
      "auto",
      "plan",
      "acceptEdits",
      "bypassPermissions",
    ]);
  });
});

describe("policyToCliPermissionMode", () => {
  it("maps every permission one-to-one to the same CLI value", () => {
    const expected: Record<PermissionModeId, string> = {
      default: "default",
      auto: "auto",
      plan: "plan",
      acceptEdits: "acceptEdits",
      bypassPermissions: "bypassPermissions",
    };
    for (const p of PERMISSION_MODES) {
      expect(policyToCliPermissionMode(p.id)).toBe(expected[p.id]);
    }
  });

  it("accepts CLI strings and normalizes legacy aliases", () => {
    expect(policyToCliPermissionMode("acceptEdits")).toBe("acceptEdits");
    expect(policyToCliPermissionMode("plan")).toBe("plan");
    expect(policyToCliPermissionMode("ask")).toBe("default");
    expect(policyToCliPermissionMode("allow_for_session")).toBe("default");
    expect(policyToCliPermissionMode("dont_ask")).toBe("default");
    expect(policyToCliPermissionMode("accept_edits")).toBe("acceptEdits");
    expect(policyToCliPermissionMode("always_approve")).toBe(
      "bypassPermissions",
    );
    expect(policyToCliPermissionMode("yolo")).toBe("bypassPermissions");
    expect(policyToCliPermissionMode("")).toBe("default");
    expect(policyToCliPermissionMode(null)).toBe("default");
    expect(policyToCliPermissionMode("unknown")).toBe("default");
  });
});

describe("normalizePermissionMode / cliPermissionModeToPolicy", () => {
  it("normalizes to the five persisted CLI names", () => {
    expect(normalizePermissionMode("default")).toBe("default");
    expect(normalizePermissionMode("PLAN")).toBe("plan");
    expect(cliPermissionModeToPolicy("acceptEdits")).toBe("acceptEdits");
    expect(cliPermissionModeToPolicy("bypassPermissions")).toBe(
      "bypassPermissions",
    );
  });
});

describe("spawn helpers", () => {
  it("permissionModeSpawnFlags always pins --permission-mode", () => {
    expect(permissionModeSpawnFlags("default")).toEqual([
      "--permission-mode",
      "default",
    ]);
    expect(permissionModeSpawnFlags("plan")).toEqual([
      "--permission-mode",
      "plan",
    ]);
    expect(permissionModeSpawnFlags("bypassPermissions")).toEqual([
      "--permission-mode",
      "bypassPermissions",
    ]);
  });

  it("alwaysApproveSpawnFlags only for bypassPermissions", () => {
    expect(alwaysApproveSpawnFlags("bypassPermissions")).toEqual([
      "--always-approve",
    ]);
    expect(alwaysApproveSpawnFlags("default")).toEqual([]);
    expect(alwaysApproveSpawnFlags("acceptEdits")).toEqual([]);
    expect(shouldPassAlwaysApprove("bypassPermissions")).toBe(true);
    expect(shouldPassAlwaysApprove("default")).toBe(false);
  });
});

describe("isCliPermissionMode", () => {
  it("validates CLI mode tokens", () => {
    expect(isCliPermissionMode("default")).toBe(true);
    expect(isCliPermissionMode("acceptEdits")).toBe(true);
    expect(isCliPermissionMode("auto")).toBe(true);
    expect(isCliPermissionMode("ask")).toBe(false);
  });
});
