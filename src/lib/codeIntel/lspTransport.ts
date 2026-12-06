import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { Transport } from "@codemirror/lsp-client";

type EventHandler = (payload: unknown) => void;
type Unlisten = () => void;

type LspBridge = {
  send: (sessionId: string, message: unknown) => Promise<void>;
  listen: (event: string, handler: EventHandler) => Promise<Unlisten>;
};

export type LspTransport = Transport & {
  prepare: () => Promise<void>;
  close: () => void;
  onFailure: (handler: (error: Error) => void) => () => void;
};

const tauriBridge: LspBridge = {
  send: (sessionId, message) => invoke<void>("lsp_send", { sessionId, message }),
  listen: async (event, handler) => {
    const unlisten = await listen<unknown>(event, (message) => handler(message.payload));
    return unlisten;
  },
};

function toError(reason: unknown): Error {
  if (reason instanceof Error) return reason;
  if (reason && typeof reason === "object") {
    const message = (reason as Record<string, unknown>).reason ??
      (reason as Record<string, unknown>).message;
    if (typeof message === "string" && message) return new Error(message);
  }
  return new Error(String(reason ?? "LSP connection closed"));
}

export function createLspTransport(
  sessionId: string,
  bridge: LspBridge = tauriBridge,
): LspTransport {
  const messageEvent = `lsp://message/${sessionId}`;
  const exitEvent = `lsp://exit/${sessionId}`;
  const messageHandlers = new Set<(value: string) => void>();
  const failureHandlers = new Set<(error: Error) => void>();
  let messageUnlisten: Unlisten | null = null;
  let exitUnlisten: Unlisten | null = null;
  let preparePromise: Promise<void> | null = null;
  let failure: Error | null = null;
  let closed = false;

  const fail = (reason: unknown) => {
    if (failure) return;
    failure = toError(reason);
    failureHandlers.forEach((handler) => handler(failure!));
  };

  const releaseListeners = () => {
    messageUnlisten?.();
    exitUnlisten?.();
    messageUnlisten = null;
    exitUnlisten = null;
  };

  return {
    async prepare() {
      if (closed) throw failure ?? new Error("LSP transport is closed");
      if (preparePromise) return preparePromise;
      preparePromise = Promise.allSettled([
        bridge.listen(messageEvent, (payload) => {
          if (closed || failure) return;
          try {
            const message = typeof payload === "string" ? payload : JSON.stringify(payload);
            if (message === undefined) throw new Error("LSP event payload is not JSON serializable");
            messageHandlers.forEach((handler) => handler(message));
          } catch (error) {
            fail(error);
          }
        }),
        bridge.listen(exitEvent, fail),
      ]).then((results) => {
        const [messageResult, exitResult] = results;
        if (messageResult.status === "rejected") {
          if (exitResult.status === "fulfilled") exitResult.value();
          throw messageResult.reason;
        }
        if (exitResult.status === "rejected") {
          messageResult.value();
          throw exitResult.reason;
        }
        const stopMessages = messageResult.value;
        const stopExit = exitResult.value;
        if (closed || failure) {
          stopMessages();
          stopExit();
          if (failure) throw failure;
          throw new Error("LSP transport is closed");
        }
        messageUnlisten = stopMessages;
        exitUnlisten = stopExit;
      }).catch((error: unknown) => {
        fail(error);
        releaseListeners();
        throw toError(error);
      });
      return preparePromise;
    },
    send(message) {
      if (closed || failure) throw failure ?? new Error("LSP transport is closed");
      let parsed: unknown;
      try {
        parsed = JSON.parse(message);
      } catch (error) {
        fail(error);
        throw toError(error);
      }
      void bridge.send(sessionId, parsed).catch(fail);
    },
    subscribe(handler) {
      if (closed || failure) throw failure ?? new Error("LSP transport is closed");
      messageHandlers.add(handler);
    },
    unsubscribe(handler) {
      messageHandlers.delete(handler);
    },
    onFailure(handler) {
      if (failure) {
        handler(failure);
        return () => {};
      }
      if (closed) {
        handler(new Error("LSP transport is closed"));
        return () => {};
      }
      failureHandlers.add(handler);
      return () => failureHandlers.delete(handler);
    },
    close() {
      if (closed) return;
      closed = true;
      releaseListeners();
      messageHandlers.clear();
      failureHandlers.clear();
    },
  };
}
