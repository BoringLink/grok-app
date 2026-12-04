import type { LSPClient } from "@codemirror/lsp-client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LspSessionManager,
  fileUri,
  languageForPath,
  normalizeLspStatus,
  type LspServerStatus,
  type LspStatus,
} from "./lspSession";
import type { LspTransport } from "./lspTransport";

const SERVER: LspServerStatus = {
  id: "typescript",
  name: "TypeScript",
  source: "user",
  extensionToLanguage: { ".ts": "typescript", tsx: "typescriptreact" },
  state: "stopped",
};

function status(projectPath: string, servers: LspServerStatus[] = [SERVER]): LspStatus {
  return { projectPath, projectConfigUsed: false, servers, configErrors: [] };
}

function createManager(initial = [SERVER]) {
  let nextId = 0;
  const clients: Array<{ connect: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }> = [];
  const transports: Array<{ close: ReturnType<typeof vi.fn> }> = [];
  const dependencies = {
    status: vi.fn(async (projectPath: string) => status(projectPath, initial)),
    start: vi.fn(async () => ({ sessionId: `session-${++nextId}` })),
    stop: vi.fn(async () => {}),
    createTransport: vi.fn(() => {
      const transport = {
        prepare: vi.fn().mockResolvedValue(undefined),
        send: vi.fn(),
        subscribe: vi.fn(),
        unsubscribe: vi.fn(),
        close: vi.fn(),
        onFailure: vi.fn(() => vi.fn()),
      } as unknown as LspTransport;
      transports.push(transport as unknown as { close: ReturnType<typeof vi.fn> });
      return transport;
    }),
    createClient: vi.fn(() => {
      const client = {
        initializing: Promise.resolve(null),
        connect: vi.fn(),
        disconnect: vi.fn(),
        sync: vi.fn(),
        request: vi.fn(),
      } as unknown as LSPClient & {
        connect: ReturnType<typeof vi.fn>;
        disconnect: ReturnType<typeof vi.fn>;
      };
      clients.push(client);
      return client;
    }),
  };
  return { manager: new LspSessionManager(dependencies), dependencies, clients, transports };
}

const request = (overrides: Partial<Parameters<LspSessionManager["acquire"]>[0]> = {}) => ({
  projectPath: "/repo",
  path: "src/main.ts",
  enabled: true,
  ...overrides,
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("LSP session manager", () => {
  it("does not start a server when the project has no configuration entries", async () => {
    const { manager, dependencies } = createManager([]);

    await expect(manager.acquire(request())).resolves.toBeNull();
    expect(dependencies.status).toHaveBeenCalledWith("/repo");
    expect(dependencies.start).not.toHaveBeenCalled();
  });

  it("falls back without starting when lsp_status rejects", async () => {
    const { manager, dependencies } = createManager();
    dependencies.status.mockRejectedValueOnce(new Error("host unavailable"));
    vi.spyOn(console, "warn").mockImplementation(() => {});

    await expect(manager.acquire(request())).resolves.toBeNull();
    expect(dependencies.start).not.toHaveBeenCalled();
  });

  it("does not start a configured server for an unsupported extension", async () => {
    const { manager, dependencies } = createManager();

    await expect(manager.acquire(request({ path: "README.md" }))).resolves.toBeNull();
    expect(dependencies.status).toHaveBeenCalledWith("/repo");
    expect(dependencies.start).not.toHaveBeenCalled();
  });

  it("selects the first stopped or ready server matching the file extension", async () => {
    const ready = { ...SERVER, id: "ready-ts", state: "ready" as const };
    const stopped = { ...SERVER, id: "stopped-ts" };
    const { manager, dependencies } = createManager([ready, stopped]);
    const lease = await manager.acquire(request());

    expect(languageForPath("src/main.ts", [ready, stopped])).toEqual({
      server: ready,
      languageId: "typescript",
    });
    expect(dependencies.start).toHaveBeenCalledTimes(1);
    expect(dependencies.start).toHaveBeenCalledWith("/repo", "ready-ts");
    expect(lease?.uri).toBe("file:///repo/src/main.ts");
    expect(lease?.languageId).toBe("typescript");
    lease?.release();
  });

  it("keeps server order when more than one extension mapping matches", async () => {
    const first = { ...SERVER, id: "first", extensionToLanguage: { ts: "typescript" } };
    const later = { ...SERVER, id: "later", extensionToLanguage: { "d.ts": "typescript" } };
    const { manager, dependencies } = createManager([first, later]);

    const lease = await manager.acquire(request({ path: "src/types.d.ts" }));

    expect(dependencies.start).toHaveBeenCalledWith("/repo", "first");
    expect(lease?.languageId).toBe("typescript");
    lease?.release();
  });

  it("reuses one client session per project and server until the last document closes", async () => {
    const { manager, dependencies, clients, transports } = createManager();
    const first = await manager.acquire(request({ path: "src/first.ts" }));
    const second = await manager.acquire(request({ path: "src/second.ts" }));

    expect(first?.sessionId).toBe(second?.sessionId);
    expect(first?.client).toBe(second?.client);
    expect(dependencies.start).toHaveBeenCalledTimes(1);
    first?.release();
    await Promise.resolve();
    expect(dependencies.stop).not.toHaveBeenCalled();

    second?.release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(dependencies.stop).toHaveBeenCalledWith("session-1");
    expect(clients[0]?.disconnect).toHaveBeenCalledTimes(1);
    expect(transports[0]?.close).toHaveBeenCalledTimes(1);
  });

  it("stops the old project's session before starting one for a switched project", async () => {
    const { manager, dependencies, clients } = createManager();
    const oldLease = await manager.acquire(request());
    const nextLease = await manager.acquire(request({ projectPath: "/other" }));

    expect(dependencies.stop).toHaveBeenCalledWith("session-1");
    expect(clients[0]?.disconnect).toHaveBeenCalledTimes(1);
    expect(dependencies.start).toHaveBeenLastCalledWith("/other", "typescript");
    expect(nextLease?.uri).toBe("file:///other/src/main.ts");
    oldLease?.release();
    nextLease?.release();
  });

  it.each([
    ["setting off", { enabled: false }],
    ["oversized file", { oversized: true }],
    ["truncated file", { truncated: true }],
    ["SSH project", { remote: true }],
  ])("skips startup for %s", async (_label, overrides) => {
    const { manager, dependencies } = createManager();

    await expect(manager.acquire(request(overrides))).resolves.toBeNull();
    expect(dependencies.status).not.toHaveBeenCalled();
    expect(dependencies.start).not.toHaveBeenCalled();
  });

  it("skips servers in a failed state", async () => {
    const failed = { ...SERVER, state: "failed" as const, reason: "/private/path" };
    const { manager, dependencies } = createManager([failed]);

    await expect(manager.acquire(request())).resolves.toBeNull();
    expect(dependencies.start).not.toHaveBeenCalled();
  });

  it("encodes document URIs for POSIX and Windows project roots", () => {
    expect(fileUri("/repo", "src/a file.ts")).toBe("file:///repo/src/a%20file.ts");
    expect(fileUri("C:\\repo", "src\\main.ts")).toBe("file:///C:/repo/src/main.ts");
  });

  it("only exposes allowlisted, safe status reasons", () => {
    const normalized = normalizeLspStatus({
      servers: [
        { ...SERVER, reason: "command was not found on PATH" },
        { ...SERVER, id: "unsafe", reason: "/private/project/config" },
      ],
      configErrors: ["user LSP config is invalid JSON", "/private/project/lsp.json"],
    }, "/repo");

    expect(normalized.servers[0]?.reason).toBe("command was not found on PATH");
    expect(normalized.servers[1]?.reason).toBeUndefined();
    expect(normalized.configErrors).toEqual(["user LSP config is invalid JSON"]);
  });
});
