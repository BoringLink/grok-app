import { describe, expect, it } from "vitest";
import {
  envComputerNotice,
  envComputerSwitchErrorKey,
  formatSshHostMeta,
  sshHostRows,
} from "./envComputerModel";

describe("envComputerModel", () => {
  it("formats user · hostname · non-default port without duplicates", () => {
    expect(
      formatSshHostMeta({ user: "soren", hostname: "10.0.0.2", port: 2222 }),
    ).toBe("soren · 10.0.0.2 · :2222");
    expect(formatSshHostMeta({ user: null, hostname: "dev.example.com", port: 22 })).toBe(
      "dev.example.com",
    );
    expect(formatSshHostMeta({ user: "dev.example.com", hostname: "dev.example.com", port: 22 })).toBe(
      "dev.example.com",
    );
    expect(formatSshHostMeta({ user: null, hostname: null, port: null })).toBe("");
  });

  it("deduplicates blank/duplicate aliases and marks only the matching alias with a path active", () => {
    const rows = sshHostRows(
      [
        { alias: " devbox ", hostname: "a" },
        { alias: "devbox", hostname: "b" },
        { alias: "  " },
        { alias: "gpu" },
      ],
      "devbox",
      "/srv/api",
    );
    expect(rows.map((r) => r.host.alias)).toEqual(["devbox", "gpu"]);
    expect(rows[0]!.host.hostname).toBe("a");
    expect(rows.map((r) => r.active)).toEqual([true, false]);
    expect(sshHostRows([{ alias: "devbox" }], "devbox", "").every((r) => !r.active)).toBe(true);
    expect(sshHostRows([{ alias: "devbox" }], null, "/srv/api").every((r) => !r.active)).toBe(true);
  });

  it("classifies SSH notices only when there are no concrete hosts", () => {
    const base = { hosts: [], configPath: "/u/.ssh/config", configExists: true, sshFound: true };
    expect(envComputerNotice(base, 0)).toEqual({ kind: "empty" });
    expect(envComputerNotice({ ...base, configExists: false }, 0)).toEqual({
      kind: "configMissing",
      path: "/u/.ssh/config",
    });
    expect(envComputerNotice({ ...base, sshFound: false }, 0)).toEqual({
      kind: "sshMissing",
    });
    expect(envComputerNotice({ ...base, sshFound: false }, 2)).toBeNull();
    expect(envComputerNotice(null, 0)).toBeNull();
  });

  it("maps switch errors to localized keys without swallowing unknown causes", () => {
    expect(envComputerSwitchErrorKey(new Error("session_move_busy")).key).toBe(
      "side.env.computerBusy",
    );
    expect(envComputerSwitchErrorKey(new Error("session_move_untrusted")).key).toBe(
      "side.env.computerUntrusted",
    );
    expect(envComputerSwitchErrorKey(new Error("session_move_path_missing")).key).toBe(
      "side.env.computerPathMissing",
    );
    expect(envComputerSwitchErrorKey(new Error("desktop-only")).key).toBe(
      "side.env.computerHostOnly",
    );
    const fallback = envComputerSwitchErrorKey(new Error("connection refused"));
    expect(fallback.key).toBe("side.env.computerSwitchError");
    expect(fallback.vars?.reason).toContain("connection refused");
  });
});
