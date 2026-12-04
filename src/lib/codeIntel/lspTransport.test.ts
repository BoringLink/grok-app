import { beforeEach, describe, expect, it, vi } from "vitest";
import { createLspTransport } from "./lspTransport";

const tauriMocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: tauriMocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: tauriMocks.listen }));

function createBridge() {
  const handlers = new Map<string, (payload: unknown) => void>();
  const unlisten = vi.fn();
  const bridge = {
    send: vi.fn().mockResolvedValue(undefined),
    listen: vi.fn(async (event: string, handler: (payload: unknown) => void) => {
      handlers.set(event, handler);
      return () => {
        handlers.delete(event);
        unlisten(event);
      };
    }),
  };
  return { bridge, handlers, unlisten };
}

beforeEach(() => {
  tauriMocks.invoke.mockReset().mockResolvedValue(undefined);
  tauriMocks.listen.mockReset().mockImplementation(async () => () => {});
});

describe("CodeMirror LSP transport", () => {
  it("connects the default bridge to Tauri invoke and listen with per-session topics", async () => {
    const callbacks = new Map<string, (event: { payload: unknown }) => void>();
    const unlisten = vi.fn();
    tauriMocks.listen.mockImplementation(async (event, handler) => {
      callbacks.set(event, handler);
      return () => unlisten(event);
    });
    const transport = createLspTransport("native-session");
    const handler = vi.fn();
    await transport.prepare();
    transport.subscribe(handler);
    transport.send('{"jsonrpc":"2.0","method":"initialized"}');
    callbacks.get("lsp://message/native-session")?.({ payload: { jsonrpc: "2.0", id: 9 } });

    expect(tauriMocks.invoke).toHaveBeenCalledWith("lsp_send", {
      sessionId: "native-session",
      message: { jsonrpc: "2.0", method: "initialized" },
    });
    expect(tauriMocks.listen).toHaveBeenNthCalledWith(
      1,
      "lsp://message/native-session",
      expect.any(Function),
    );
    expect(tauriMocks.listen).toHaveBeenNthCalledWith(
      2,
      "lsp://exit/native-session",
      expect.any(Function),
    );
    expect(handler).toHaveBeenCalledWith('{"jsonrpc":"2.0","id":9}');
    transport.close();
    expect(unlisten).toHaveBeenCalledTimes(2);
  });

  it("parses JSON-RPC strings and sends the host's JSON payload shape", async () => {
    const { bridge } = createBridge();
    const transport = createLspTransport("session-1", bridge);
    await transport.prepare();

    transport.send('{"jsonrpc":"2.0","id":1,"method":"initialize"}');
    await Promise.resolve();

    expect(bridge.send).toHaveBeenCalledWith("session-1", {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
    });
    transport.close();
  });

  it("subscribes and unsubscribes message handlers and releases both host listeners", async () => {
    const { bridge, handlers, unlisten } = createBridge();
    const transport = createLspTransport("session-2", bridge);
    const handler = vi.fn();
    await transport.prepare();
    transport.subscribe(handler);

    handlers.get("lsp://message/session-2")?.({ jsonrpc: "2.0", id: 1 });
    expect(handler).toHaveBeenCalledWith('{"jsonrpc":"2.0","id":1}');
    transport.unsubscribe(handler);
    handlers.get("lsp://message/session-2")?.({ jsonrpc: "2.0", id: 2 });
    expect(handler).toHaveBeenCalledTimes(1);

    transport.close();
    expect(unlisten).toHaveBeenCalledWith("lsp://message/session-2");
    expect(unlisten).toHaveBeenCalledWith("lsp://exit/session-2");
    expect(handlers.size).toBe(0);
  });

  it("notifies in-flight callers when the host exits or a send fails", async () => {
    const { bridge, handlers } = createBridge();
    const transport = createLspTransport("session-3", bridge);
    const onFailure = vi.fn();
    await transport.prepare();
    transport.onFailure(onFailure);

    handlers.get("lsp://exit/session-3")?.({ code: 0, reason: "server exited" });
    expect(onFailure).toHaveBeenCalledWith(expect.any(Error));
    expect(() => transport.send("{}" )).toThrow("server exited");

    transport.close();
  });

  it("turns asynchronous invoke rejection into a connection failure", async () => {
    const { bridge } = createBridge();
    bridge.send.mockRejectedValueOnce(new Error("IPC unavailable"));
    const transport = createLspTransport("session-4", bridge);
    const onFailure = vi.fn();
    await transport.prepare();
    transport.onFailure(onFailure);

    transport.send('{"jsonrpc":"2.0","method":"initialized"}');
    await Promise.resolve();

    expect(onFailure).toHaveBeenCalledWith(expect.objectContaining({ message: "IPC unavailable" }));
    expect(() => transport.send("{}" )).toThrow("IPC unavailable");
    transport.close();
  });
});
