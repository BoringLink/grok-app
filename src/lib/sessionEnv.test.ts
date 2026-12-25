import { describe, expect, it } from "vitest";
import {
  SESSION_ENV_KEY_MAX,
  SESSION_ENV_MAX_VARS,
  SESSION_ENV_TOTAL_MAX,
  SESSION_ENV_VALUE_MAX,
  isReservedEnvKey,
  isValidEnvKey,
  sessionEnvCount,
  validateSessionEnvVars,
} from "./sessionEnv";

describe("sessionEnvCount", () => {
  it("counts only rows with a non-empty key", () => {
    expect(sessionEnvCount(null)).toBe(0);
    expect(sessionEnvCount([])).toBe(0);
    expect(
      sessionEnvCount([
        { key: "A", value: "1" },
        { key: "  ", value: "2" },
        { key: "B", value: "" },
      ]),
    ).toBe(2);
  });
});

describe("sessionEnv validation", () => {
  it("accepts ASCII identifier keys", () => {
    expect(isValidEnvKey("API_KEY")).toBe(true);
    expect(isValidEnvKey("_base_url_2")).toBe(true);
    expect(isValidEnvKey("  BASE_URL  ")).toBe(true);
    expect(isValidEnvKey("2FA")).toBe(false);
    expect(isValidEnvKey("BAD-KEY")).toBe(false);
    expect(isValidEnvKey("HAS SPACE")).toBe(false);
    expect(isValidEnvKey("")).toBe(false);
    expect(isValidEnvKey("A".repeat(SESSION_ENV_KEY_MAX + 1))).toBe(false);
  });

  it("reserves app plumbing keys case-insensitively", () => {
    expect(isReservedEnvKey("GROK_HOME")).toBe(true);
    expect(isReservedEnvKey("grok_session_id")).toBe(true);
    expect(isReservedEnvKey("GROK_APP_TASKS_ENDPOINT")).toBe(true);
    expect(isReservedEnvKey("WSLENV")).toBe(true);
    expect(isReservedEnvKey("wslenv")).toBe(true);
    expect(isReservedEnvKey("OPENAI_API_KEY")).toBe(false);
    expect(isReservedEnvKey("GROK_MODELS_BASE_URL")).toBe(false);
  });

  it("drops untouched rows and trims keys but preserves values", () => {
    const result = validateSessionEnvVars([
      { key: "", value: "" },
      { key: "  TEST_API_KEY  ", value: "  sk-test  " },
      { key: "", value: "" },
      { key: "BASE_URL", value: "" },
    ]);
    expect(result).toEqual({
      ok: true,
      vars: [
        { key: "TEST_API_KEY", value: "  sk-test  " },
        { key: "BASE_URL", value: "" },
      ],
    });
  });

  it("reports invalid, duplicate, reserved, long and NUL cases", () => {
    expect(
      validateSessionEnvVars([{ key: "BAD-KEY", value: "1" }]),
    ).toEqual({
      ok: false,
      error: { reason: "invalid_key", key: "BAD-KEY" },
    });
    expect(
      validateSessionEnvVars([
        { key: "API_KEY", value: "a" },
        { key: "api_key", value: "b" },
      ]),
    ).toEqual({
      ok: false,
      error: { reason: "duplicate_key", key: "api_key" },
    });
    expect(
      validateSessionEnvVars([{ key: "GROK_HOME", value: "/tmp/x" }]),
    ).toEqual({
      ok: false,
      error: { reason: "reserved_key", key: "GROK_HOME" },
    });
    expect(
      validateSessionEnvVars([
        { key: "LONG", value: "x".repeat(SESSION_ENV_VALUE_MAX + 1) },
      ]),
    ).toEqual({
      ok: false,
      error: { reason: "value_too_long", key: "LONG" },
    });
    expect(
      validateSessionEnvVars([{ key: "NUL", value: "a\0b" }]),
    ).toEqual({
      ok: false,
      error: { reason: "nul_value", key: "NUL" },
    });
  });

  it("caps the number of variables", () => {
    const rows = Array.from({ length: SESSION_ENV_MAX_VARS + 1 }, (_, i) => ({
      key: `VAR_${i}`,
      value: "1",
    }));
    expect(validateSessionEnvVars(rows)).toEqual({
      ok: false,
      error: { reason: "too_many", max: SESSION_ENV_MAX_VARS },
    });
  });

  it("measures limits in UTF-8 bytes and caps the total env size", () => {
    // 9,000 × 2 bytes = 18,000 bytes: over the 16 KiB per-value cap even though
    // JS length (9,000) is below it.
    const multibyte = "é".repeat(9000);
    expect(
      validateSessionEnvVars([{ key: "MULTI", value: multibyte }]),
    ).toEqual({
      ok: false,
      error: { reason: "value_too_long", key: "MULTI" },
    });

    const chunk = "a".repeat(SESSION_ENV_VALUE_MAX);
    // Two max-sized values exceed the 32 KiB total cap.
    expect(
      validateSessionEnvVars([
        { key: "A", value: chunk },
        { key: "B", value: chunk },
      ]),
    ).toEqual({
      ok: false,
      error: { reason: "total_too_large", max: SESSION_ENV_TOTAL_MAX },
    });
    expect(
      validateSessionEnvVars([{ key: "A", value: "small" }]).ok,
    ).toBe(true);
  });
});
