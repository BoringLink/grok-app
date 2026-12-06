import { LSPClient, serverDiagnostics } from "@codemirror/lsp-client";
import { invoke } from "@tauri-apps/api/core";
import { createLspTransport, type LspTransport } from "./lspTransport";

export type LspServerState = "ready" | "stopped" | "starting" | "failed";

export type LspServerStatus = {
  id: string;
  name: string;
  source: "project" | "user";
  extensionToLanguage: Record<string, string>;
  state: LspServerState;
  reason?: string;
  command?: string;
  args?: string[];
};

export type LspStatus = {
  projectPath: string;
  projectConfigUsed: boolean;
  servers: LspServerStatus[];
  configErrors: string[];
};

export type LspSessionRequest = {
  projectPath: string;
  path: string;
  enabled: boolean;
  remote?: boolean;
  truncated?: boolean;
  oversized?: boolean;
};

export type LspSessionLease = {
  sessionId: string;
  client: LSPClient;
  uri: string;
  languageId: string;
  server: LspServerStatus;
  onFailure: (handler: (error: Error) => void) => () => void;
  release: () => void;
};

type StartedSession = { sessionId: string };

type SessionDependencies = {
  status: (projectPath: string) => Promise<LspStatus>;
  start: (projectPath: string, serverId: string) => Promise<StartedSession>;
  stop: (sessionId: string) => Promise<void>;
  createTransport: (sessionId: string) => LspTransport;
  createClient: (projectPath: string) => LSPClient;
};

type ManagedSession = {
  key: string;
  projectPath: string;
  sessionId: string;
  server: LspServerStatus;
  languageId: string;
  client: LSPClient;
  transport: LspTransport;
  references: number;
  listeners: Set<(error: Error) => void>;
  removeFailureListener: () => void;
  stopping: boolean;
};

const SAFE_FAILURE_REASONS = new Set([
  "server entry must be an object",
  "command must be a non-empty PATH command",
  "command must resolve through PATH",
  "command was not found on PATH",
  "command on PATH is not runnable",
  "command on PATH is unavailable",
  "commands from node_modules/.bin are not allowed",
  "args must be an array of strings",
  "args must contain only NUL-free strings",
  "startupTimeout must be a positive integer",
  "extensionToLanguage must be an object",
  "extensionToLanguage values must be strings",
  "extensionToLanguage must be NUL-free",
  "env must be an object of strings",
  "env must contain only strings",
  "env keys and values must be valid and NUL-free",
  "language server failed to start",
  "project changed before language server startup",
  "language server is already starting",
  "project language server limit reached",
  "invalid server message",
  "language server process could not be monitored",
  "language server startup timed out",
  "language server exited unexpectedly",
  "user LSP config is not a regular file",
  "project LSP config is not a regular file",
  "user LSP config is unavailable",
  "project LSP config is unavailable",
  "project root is unavailable",
  "project LSP config is outside the project root",
  "user LSP config is unreadable",
  "project LSP config is unreadable",
  "user LSP config is invalid JSON",
  "project LSP config is invalid JSON",
  "user LSP config must contain server entries",
  "project LSP config must contain server entries",
]);

export const MAX_LSP_DOCUMENT_BYTES = 2 * 1024 * 1024;

export function isLspDocumentOversized(text: string): boolean {
  return new TextEncoder().encode(text).byteLength > MAX_LSP_DOCUMENT_BYTES;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function safeReason(value: unknown): string | undefined {
  return typeof value === "string" && SAFE_FAILURE_REASONS.has(value) ? value : undefined;
}

function normalizeServer(value: unknown): LspServerStatus | null {
  const raw = record(value);
  const id = typeof raw.id === "string" ? raw.id.slice(0, 120) : "";
  const name = typeof raw.name === "string" ? raw.name.slice(0, 120) : id;
  if (!id || !name) return null;
  const extensionToLanguage = Object.fromEntries(
    Object.entries(record(raw.extensionToLanguage)).flatMap(([extension, language]) =>
      typeof language === "string" && extension.length <= 32 && language.length <= 120
        ? [[extension, language]]
        : [],
    ),
  );
  const state = ["ready", "stopped", "starting", "failed"].includes(String(raw.state))
    ? (raw.state as LspServerState)
    : "failed";
  const server: LspServerStatus = {
    id,
    name,
    source: raw.source === "project" ? "project" : "user",
    extensionToLanguage,
    state,
    args: Array.isArray(raw.args)
      ? raw.args.filter((arg): arg is string => typeof arg === "string").slice(0, 64)
      : [],
  };
  const command = typeof raw.command === "string" ? raw.command.trim() : "";
  if (command) server.command = command.slice(0, 2048);
  const reason = safeReason(raw.reason);
  if (reason) server.reason = reason;
  return server;
}

export function normalizeLspStatus(value: unknown, projectPath: string): LspStatus {
  const raw = record(value);
  return {
    projectPath:
      typeof raw.projectPath === "string" && raw.projectPath.trim()
        ? raw.projectPath
        : projectPath,
    projectConfigUsed: raw.projectConfigUsed === true,
    servers: Array.isArray(raw.servers)
      ? raw.servers.flatMap((server) => {
          const normalized = normalizeServer(server);
          return normalized ? [normalized] : [];
      })
      : [],
    configErrors: Array.isArray(raw.configErrors)
      ? raw.configErrors.flatMap((reason) => {
          const safe = safeReason(reason);
          return safe ? [safe] : [];
        })
      : [],
  };
}

export async function lspStatus(projectPath: string): Promise<LspStatus> {
  const root = projectPath.trim();
  if (!root) throw new Error("projectPath is required");
  const value = await invoke<unknown>("lsp_status", { projectPath: root });
  return normalizeLspStatus(value, root);
}

function safeRelativePath(path: string): boolean {
  const normalized = path.replace(/\\/g, "/");
  return !!normalized.trim() && !normalized.startsWith("/") &&
    !/^[A-Za-z]:\//.test(normalized) && !normalized.split("/").includes("..");
}

export function languageForPath(
  path: string,
  servers: readonly LspServerStatus[],
): { server: LspServerStatus; languageId: string } | null {
  const normalizedPath = path.replace(/\\/g, "/").toLowerCase();
  const match = servers.flatMap((server) => {
    if (server.state !== "ready" && server.state !== "stopped") return [];
    const extension = Object.entries(server.extensionToLanguage)
      .map(([rawExtension, languageId]) => ({
        extension: rawExtension.replace(/^\./, "").toLowerCase(),
        languageId,
      }))
      .filter((entry) => entry.extension && entry.languageId)
      .sort((left, right) => right.extension.length - left.extension.length)
      .find((entry) => normalizedPath.endsWith(`.${entry.extension}`));
    return extension ? [{ server, languageId: extension.languageId }] : [];
  })[0];
  return match ? { server: match.server, languageId: match.languageId } : null;
}

function encodeFileUriPath(path: string): string {
  return path.split("/").map((part, index) => {
    if (index === 0) return "";
    if (index === 1 && /^[A-Za-z]:$/.test(part)) return part;
    return encodeURIComponent(part);
  }).join("/");
}

export function fileUri(projectPath: string, relativePath: string): string {
  const root = projectPath.replace(/\\/g, "/").replace(/\/+$/, "");
  const normalizedRelativePath = relativePath.replace(/\\/g, "/").replace(/^\/+/, "");
  const absolute = `${root}/${normalizedRelativePath}`;
  const uriPath = /^[A-Za-z]:\//.test(absolute) ? `/${absolute}` : absolute;
  return `file://${encodeFileUriPath(uriPath)}`;
}

function rootUri(projectPath: string): string {
  const normalized = projectPath.replace(/\\/g, "/");
  const uriPath = /^[A-Za-z]:\//.test(normalized) ? `/${normalized}` : normalized;
  return `file://${encodeFileUriPath(uriPath)}`;
}

function sessionKey(projectPath: string, serverId: string): string {
  return `${projectPath}\u0000${serverId}`;
}

const defaultDependencies: SessionDependencies = {
  status: lspStatus,
  start: (projectPath, serverId) =>
    invoke<StartedSession>("lsp_start", { projectPath, serverId }),
  stop: (sessionId) => invoke<void>("lsp_stop", { sessionId }),
  createTransport: createLspTransport,
  createClient: (projectPath) => new LSPClient({
    rootUri: rootUri(projectPath),
    timeout: 10_000,
    extensions: [serverDiagnostics()],
  }),
};

export class LspSessionManager {
  private readonly sessions = new Map<string, ManagedSession>();
  private readonly pendingStarts = new Map<string, Promise<ManagedSession | null>>();
  private readonly pendingStatuses = new Map<string, Promise<LspStatus>>();
  private activeProject: string | null = null;
  private projectSwitch: { projectPath: string; promise: Promise<void> } | null = null;
  private generation = 0;

  constructor(private readonly dependencies: SessionDependencies = defaultDependencies) {}

  async acquire(request: LspSessionRequest): Promise<LspSessionLease | null> {
    const projectPath = request.projectPath.trim();
    if (
      !request.enabled || request.remote || request.truncated || request.oversized ||
      !projectPath || !safeRelativePath(request.path)
    ) return null;

    await this.selectProject(projectPath);
    const generation = this.generation;
    if (this.activeProject !== projectPath) return null;
    let status: LspStatus;
    try {
      status = await this.readStatus(projectPath);
    } catch (error) {
      console.warn("[code-intel] language server status unavailable", error);
      return null;
    }
    if (generation !== this.generation || this.activeProject !== projectPath) return null;

    const match = languageForPath(request.path, status.servers);
    if (!match) return null;

    const key = sessionKey(projectPath, match.server.id);
    const session = await this.getOrStart(key, projectPath, match.server, match.languageId, generation);
    if (!session || session.stopping || generation !== this.generation) return null;
    session.references += 1;
    let released = false;
    return {
      sessionId: session.sessionId,
      client: session.client,
      uri: fileUri(projectPath, request.path),
      languageId: session.languageId,
      server: session.server,
      onFailure: (handler) => {
        if (session.stopping) {
          handler(new Error("LSP session is closed"));
          return () => {};
        }
        session.listeners.add(handler);
        return () => session.listeners.delete(handler);
      },
      release: () => {
        if (released) return;
        released = true;
        session.references = Math.max(0, session.references - 1);
        if (session.references === 0) {
          queueMicrotask(() => {
            if (session.references === 0 && this.sessions.get(key) === session) {
              void this.stopSession(session, true);
            }
          });
        }
      },
    };
  }

  async disposeAll(): Promise<void> {
    this.generation += 1;
    this.activeProject = null;
    const sessions = Array.from(this.sessions.values());
    this.sessions.clear();
    await Promise.all(sessions.map((session) => this.stopSession(session, true)));
  }

  private async selectProject(projectPath: string): Promise<void> {
    if (this.activeProject === projectPath) {
      if (this.projectSwitch?.projectPath === projectPath) await this.projectSwitch.promise;
      return;
    }
    this.generation += 1;
    this.activeProject = projectPath;
    const oldSessions = Array.from(this.sessions.values());
    this.sessions.clear();
    const transition = Promise.all(oldSessions.map((session) => this.stopSession(session, true)))
      .then(() => {});
    this.projectSwitch = { projectPath, promise: transition };
    try {
      await transition;
    } finally {
      if (this.projectSwitch?.promise === transition) this.projectSwitch = null;
    }
  }

  private async readStatus(projectPath: string): Promise<LspStatus> {
    const pending = this.pendingStatuses.get(projectPath);
    if (pending) return pending;
    const request = this.dependencies.status(projectPath);
    this.pendingStatuses.set(projectPath, request);
    try {
      return await request;
    } finally {
      if (this.pendingStatuses.get(projectPath) === request) {
        this.pendingStatuses.delete(projectPath);
      }
    }
  }

  private async getOrStart(
    key: string,
    projectPath: string,
    server: LspServerStatus,
    languageId: string,
    generation: number,
  ): Promise<ManagedSession | null> {
    const existing = this.sessions.get(key);
    if (existing && !existing.stopping) return existing;
    const pending = this.pendingStarts.get(key);
    if (pending) return pending;

    const start = this.startSession(key, projectPath, server, languageId, generation);
    this.pendingStarts.set(key, start);
    try {
      return await start;
    } finally {
      if (this.pendingStarts.get(key) === start) this.pendingStarts.delete(key);
    }
  }

  private async startSession(
    key: string,
    projectPath: string,
    server: LspServerStatus,
    languageId: string,
    generation: number,
  ): Promise<ManagedSession | null> {
    let sessionId: string | null = null;
    let managed: ManagedSession | null = null;
    let transport: LspTransport | null = null;
    try {
      const started = await this.dependencies.start(projectPath, server.id);
      sessionId = started.sessionId;
      if (generation !== this.generation || this.activeProject !== projectPath) {
        await this.dependencies.stop(sessionId).catch(() => {});
        return null;
      }

      transport = this.dependencies.createTransport(sessionId);
      await transport.prepare();
      if (generation !== this.generation || this.activeProject !== projectPath) {
        transport.close();
        await this.dependencies.stop(sessionId).catch(() => {});
        return null;
      }
      const client = this.dependencies.createClient(projectPath);
      managed = {
        key,
        projectPath,
        sessionId,
        server,
        languageId,
        client,
        transport,
        references: 0,
        listeners: new Set(),
        removeFailureListener: () => {},
        stopping: false,
      };
      this.sessions.set(key, managed);
      let rejectExit: (error: Error) => void = () => {};
      const exited = new Promise<never>((_, reject) => {
        rejectExit = reject;
      });
      managed.removeFailureListener = transport.onFailure((error) => {
        rejectExit(error);
        void this.stopSession(managed!, false, error);
      });
      client.connect(transport);
      await Promise.race([client.initializing, exited]);
      if (managed.stopping || generation !== this.generation) {
        await this.stopSession(managed, true);
        return null;
      }
      return managed;
    } catch (error) {
      if (managed) {
        await this.stopSession(
          managed,
          true,
          error instanceof Error ? error : new Error(String(error)),
        );
      }
      else {
        transport?.close();
        if (sessionId) await this.dependencies.stop(sessionId).catch(() => {});
      }
      console.warn("[code-intel] language server startup failed", error);
      return null;
    }
  }

  private async stopSession(
    session: ManagedSession,
    stopHost: boolean,
    reason = new Error("LSP session stopped"),
  ): Promise<void> {
    if (session.stopping) return;
    session.stopping = true;
    if (this.sessions.get(session.key) === session) this.sessions.delete(session.key);
    session.removeFailureListener();
    session.listeners.forEach((listener) => listener(reason));
    session.listeners.clear();
    session.client.disconnect();
    session.transport.close();
    if (stopHost) {
      try {
        await this.dependencies.stop(session.sessionId);
      } catch (error) {
        console.warn("[code-intel] language server stop failed", error);
      }
    }
  }
}

export const lspSessionManager = new LspSessionManager();
