import type { LSPClient } from "@codemirror/lsp-client";
import { toProjectRelative } from "./paths";
import type {
  CodeIntelLocation,
  DefinitionResult,
  OutlineSymbol,
} from "./types";

const REQUEST_TIMEOUT_MS = 1_500;
const MAX_LSP_LOCATIONS = 5_000;
const MAX_LSP_OUTLINE_SYMBOLS = 5_000;
const MAX_LSP_OUTLINE_DEPTH = 32;
const MAX_LSP_HOVER_CHARACTERS = 20_000;

export type LspQueryContext = {
  client: LSPClient;
  projectPath: string;
  uri: string;
  onFailure?: (handler: (error: Error) => void) => () => void;
};

type LspPosition = { line: number; character: number };
type LspRange = { start: LspPosition; end: LspPosition };

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function asPosition(value: unknown): LspPosition | null {
  const raw = asRecord(value);
  return Number.isInteger(raw.line) && Number.isInteger(raw.character) &&
    Number(raw.line) >= 0 && Number(raw.character) >= 0
    ? { line: Number(raw.line), character: Number(raw.character) }
    : null;
}

function asRange(value: unknown): LspRange | null {
  const raw = asRecord(value);
  const start = asPosition(raw.start);
  const end = asPosition(raw.end);
  return start && end ? { start, end } : null;
}

function pathFromUri(uri: unknown, projectPath: string): string | null {
  if (typeof uri !== "string") return null;
  try {
    const parsed = new URL(uri);
    if (parsed.protocol !== "file:" || (parsed.host && parsed.host !== "localhost")) return null;
    let absolute = decodeURIComponent(parsed.pathname);
    if (/^\/[A-Za-z]:\//.test(absolute)) absolute = absolute.slice(1);
    return toProjectRelative(projectPath, absolute);
  } catch {
    return null;
  }
}

function locationFromLsp(
  value: unknown,
  projectPath: string,
  source: CodeIntelLocation["source"],
): CodeIntelLocation | null {
  const raw = asRecord(value);
  const uri = raw.uri ?? raw.targetUri;
  const path = pathFromUri(uri, projectPath);
  const range = asRange(raw.targetSelectionRange ?? raw.range ?? raw.targetRange);
  if (!path || !range) return null;
  return {
    path,
    line: range.start.line + 1,
    column: range.start.character + 1,
    endLine: range.end.line + 1,
    endColumn: range.end.character + 1,
    source,
  };
}

function locationsFromLsp(
  value: unknown,
  projectPath: string,
  source: CodeIntelLocation["source"],
): CodeIntelLocation[] {
  const values = (Array.isArray(value) ? value : value == null ? [] : [value])
    .slice(0, MAX_LSP_LOCATIONS);
  const byLocation = new Map<string, CodeIntelLocation>();
  values.forEach((item) => {
    const location = locationFromLsp(item, projectPath, source);
    if (location) {
      byLocation.set(`${location.path}:${location.line}:${location.column}`, location);
    }
  });
  return Array.from(byLocation.values());
}

async function request<T>(context: LspQueryContext, method: string, params: unknown): Promise<T> {
  context.client.sync();
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  let removeFailureListener = () => {};
  const failure = context.onFailure
    ? new Promise<T>((_, reject) => {
        removeFailureListener = context.onFailure!((error) => reject(error));
      })
    : null;
  const pending = context.client.request<unknown, T>(method, params);
  try {
    const timeout = new Promise<T>((_, reject) => {
        timeoutId = setTimeout(() => {
          context.client.cancelRequest(params);
          reject(new Error(`LSP request timed out: ${method}`));
        }, REQUEST_TIMEOUT_MS);
    });
    return await Promise.race(failure ? [pending, failure, timeout] : [pending, timeout]);
  } finally {
    if (timeoutId !== null) clearTimeout(timeoutId);
    removeFailureListener();
  }
}

export async function lspDefinition(
  context: LspQueryContext,
  line: number,
  column: number,
): Promise<DefinitionResult | null> {
  const locations = locationsFromLsp(
    await request(context, "textDocument/definition", {
      textDocument: { uri: context.uri },
      position: { line: line - 1, character: column - 1 },
    }),
    context.projectPath,
    "lsp",
  );
  return locations.length
    ? { locations, confidence: locations.length > 1 ? "ambiguous" : "exact", source: "lsp" }
    : null;
}

export async function lspReferences(
  context: LspQueryContext,
  line: number,
  column: number,
): Promise<CodeIntelLocation[]> {
  const locations = locationsFromLsp(
    await request(context, "textDocument/references", {
      textDocument: { uri: context.uri },
      position: { line: line - 1, character: column - 1 },
      context: { includeDeclaration: true },
    }),
    context.projectPath,
    "lsp",
  );
  return locations;
}

const SYMBOL_KINDS: Record<number, string> = {
  1: "file",
  2: "module",
  3: "namespace",
  4: "package",
  5: "class",
  6: "method",
  7: "property",
  8: "field",
  9: "constructor",
  10: "enum",
  11: "interface",
  12: "function",
  13: "variable",
  14: "constant",
  15: "string",
  16: "number",
  17: "boolean",
  18: "array",
  19: "object",
  20: "key",
  21: "null",
  22: "enum member",
  23: "struct",
  24: "event",
  25: "operator",
  26: "type parameter",
};

function outlineSymbol(
  value: unknown,
  budget: { remaining: number },
  depth = 0,
): OutlineSymbol | null {
  if (budget.remaining <= 0 || depth > MAX_LSP_OUTLINE_DEPTH) return null;
  budget.remaining -= 1;
  const raw = asRecord(value);
  const name = typeof raw.name === "string" ? raw.name : "";
  const kind = typeof raw.kind === "number" ? SYMBOL_KINDS[raw.kind] ?? "symbol" : "symbol";
  const location = asRecord(raw.location);
  const range = asRange(raw.range ?? location.range);
  if (!name || !range) return null;
  const children = Array.isArray(raw.children)
    ? raw.children.slice(0, budget.remaining).flatMap((child) => {
        const normalized = outlineSymbol(child, budget, depth + 1);
        return normalized ? [normalized] : [];
      })
    : [];
  return {
    name,
    kind,
    line: range.start.line + 1,
    column: range.start.character + 1,
    endLine: range.end.line + 1,
    endColumn: range.end.character + 1,
    exported: false,
    children,
  };
}

export async function lspOutline(
  context: LspQueryContext,
): Promise<OutlineSymbol[]> {
  const values = await request<unknown>(context, "textDocument/documentSymbol", {
    textDocument: { uri: context.uri },
  });
  const budget = { remaining: MAX_LSP_OUTLINE_SYMBOLS };
  return Array.isArray(values)
    ? values.slice(0, MAX_LSP_OUTLINE_SYMBOLS).flatMap((value) => {
        const symbol = outlineSymbol(value, budget);
        return symbol ? [symbol] : [];
      })
    : [];
}

function textFromMarkup(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(textFromMarkup).filter(Boolean).join("\n");
  const raw = asRecord(value);
  if (typeof raw.value === "string") return raw.value;
  return "";
}

export async function lspHover(
  context: LspQueryContext,
  line: number,
  column: number,
): Promise<string | null> {
  const result = await request<unknown>(context, "textDocument/hover", {
    textDocument: { uri: context.uri },
    position: { line: line - 1, character: column - 1 },
  });
  const contents = textFromMarkup(asRecord(result).contents).trim();
  if (!contents) return null;
  return contents.length > MAX_LSP_HOVER_CHARACTERS
    ? `${contents.slice(0, MAX_LSP_HOVER_CHARACTERS)}…`
    : contents;
}

export function flattenOutline(symbols: readonly OutlineSymbol[]): OutlineSymbol[] {
  return symbols.flatMap((symbol) => [symbol, ...flattenOutline(symbol.children)]);
}
