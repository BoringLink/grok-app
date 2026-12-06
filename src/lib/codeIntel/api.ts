/**
 * Typed Tauri invoke wrappers for code intelligence.
 *
 * Every call normalizes its input before crossing the boundary and coerces the
 * response into the documented shape, so a partial host payload degrades to an
 * empty result instead of crashing a list render.
 */

import { invoke } from "@tauri-apps/api/core";
import { toOneBasedLocation } from "./modifierClick";
import type {
  CodeIntelConfidence,
  CodeIntelLocation,
  CodeIntelSource,
  CodeIntelStatus,
  DefinitionInput,
  DefinitionResult,
  DependencyDirection,
  DependencyEdge,
  DependencyNode,
  DependencyTree,
  DependencyTreeInput,
  OutlineResult,
  OutlineSymbol,
  ReferenceInput,
  ReferenceResult,
  WorkspaceSymbol,
  WorkspaceSymbolsInput,
  WorkspaceSymbolsResult,
} from "./types";

export const DEPENDENCY_DEPTH_MIN = 1;
export const DEPENDENCY_DEPTH_MAX = 3;

const DIRECTIONS: readonly DependencyDirection[] = ["both", "imports", "importedBy"];
const CONFIDENCES: readonly CodeIntelConfidence[] = [
  "exact",
  "import",
  "name-match",
  "ambiguous",
];
const SOURCES: readonly CodeIntelSource[] = ["index", "lsp"];

function requireNonEmpty(value: string, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`codeIntel: ${field} is required`);
  }
  return value;
}

function requirePosition(line: number, column: number): { line: number; column: number } {
  const position = toOneBasedLocation(line, column);
  if (!position) {
    throw new Error(`codeIntel: line and column must be integers >= 1`);
  }
  return position;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asBoolean(value: unknown, fallback = false): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function asLocation(value: unknown): CodeIntelLocation | null {
  const raw = asRecord(value);
  const path = asString(raw.path);
  const line = asNumber(raw.line);
  const column = asNumber(raw.column);
  if (!path || line < 1 || column < 1) return null;
  const location: CodeIntelLocation = { path, line, column };
  if (typeof raw.endLine === "number") location.endLine = raw.endLine;
  if (typeof raw.endColumn === "number") location.endColumn = raw.endColumn;
  return location;
}

function asLocations(value: unknown): CodeIntelLocation[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    const location = asLocation(entry);
    return location ? [location] : [];
  });
}

function asSymbol(value: unknown): OutlineSymbol | null {
  const raw = asRecord(value);
  const name = asString(raw.name);
  const line = asNumber(raw.line);
  const column = asNumber(raw.column);
  if (!name || line < 1 || column < 1) return null;
  return {
    name,
    kind: asString(raw.kind, "unknown"),
    line,
    column,
    endLine: asNumber(raw.endLine, line),
    endColumn: asNumber(raw.endColumn, column),
    exported: asBoolean(raw.exported),
    children: asSymbols(raw.children),
  };
}

function asSymbols(value: unknown): OutlineSymbol[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    const symbol = asSymbol(entry);
    return symbol ? [symbol] : [];
  });
}

function asWorkspaceSymbol(value: unknown): WorkspaceSymbol | null {
  const raw = asRecord(value);
  const name = asString(raw.name);
  const path = asString(raw.path);
  const line = asNumber(raw.line);
  const column = asNumber(raw.column);
  if (!name || !path || line < 1 || column < 1) return null;
  return {
    name,
    kind: asString(raw.kind, "unknown"),
    path,
    line,
    column,
    endLine: asNumber(raw.endLine, line),
    endColumn: asNumber(raw.endColumn, column),
    exported: asBoolean(raw.exported),
  };
}

function asWorkspaceSymbols(value: unknown): WorkspaceSymbol[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    const symbol = asWorkspaceSymbol(entry);
    return symbol ? [symbol] : [];
  });
}

function asNode(value: unknown): DependencyNode | null {
  const raw = asRecord(value);
  const path = asString(raw.path);
  if (!path) return null;
  return {
    path,
    kind: "file",
    language: typeof raw.language === "string" ? raw.language : null,
  };
}

function asEdge(value: unknown): DependencyEdge | null {
  const raw = asRecord(value);
  const fromPath = asString(raw.fromPath);
  const specifier = asString(raw.specifier);
  if (!fromPath || !specifier) return null;
  const toPath = typeof raw.toPath === "string" ? raw.toPath : null;
  return {
    fromPath,
    toPath,
    specifier,
    kind: asString(raw.kind, "static"),
    line: asNumber(raw.line, 1),
    resolved: asBoolean(raw.resolved, toPath !== null),
  };
}

export function normalizeDependencyTreeInput(
  input: DependencyTreeInput,
): Required<Pick<DependencyTreeInput, "projectPath" | "path" | "depth" | "direction">> {
  const projectPath = requireNonEmpty(input.projectPath, "projectPath");
  const path = requireNonEmpty(input.path, "path");
  const rawDepth = Number.isFinite(input.depth) ? Math.floor(input.depth as number) : 1;
  const depth = Math.min(
    DEPENDENCY_DEPTH_MAX,
    Math.max(DEPENDENCY_DEPTH_MIN, rawDepth),
  );
  const direction = DIRECTIONS.includes(input.direction as DependencyDirection)
    ? (input.direction as DependencyDirection)
    : "both";
  return { projectPath, path, depth, direction };
}

function normalizeDefinitionInput(
  input: DefinitionInput,
): Record<string, unknown> {
  const projectPath = requireNonEmpty(input.projectPath, "projectPath");
  const path = requireNonEmpty(input.path, "path");
  const position = requirePosition(input.line, input.column);
  const payload: Record<string, unknown> = {
    projectPath,
    path,
    line: position.line,
    column: position.column,
  };
  if (typeof input.text === "string") payload.text = input.text;
  return payload;
}

function normalizeReferenceInput(input: ReferenceInput): Record<string, unknown> {
  const projectPath = requireNonEmpty(input.projectPath, "projectPath");
  const path = requireNonEmpty(input.path, "path");
  const position = requirePosition(input.line, input.column);
  return { projectPath, path, line: position.line, column: position.column };
}

export function normalizeStatus(
  value: unknown,
  projectPath: string,
): CodeIntelStatus {
  const raw = asRecord(value);
  return {
    projectPath: asString(raw.projectPath, projectPath),
    root: asString(raw.root),
    dbPath: asString(raw.dbPath),
    schemaVersion: asNumber(raw.schemaVersion),
    indexedFiles: asNumber(raw.indexedFiles),
    symbolCount: asNumber(raw.symbolCount),
    importCount: asNumber(raw.importCount),
    lastBuildMs: asNumber(raw.lastBuildMs),
    lastAccessMs: asNumber(raw.lastAccessMs),
    building: asBoolean(raw.building),
    truncated: asBoolean(raw.truncated),
    languages: Array.isArray(raw.languages)
      ? raw.languages.filter((entry): entry is string => typeof entry === "string")
      : [],
  };
}

export function normalizeDefinitionResult(value: unknown): DefinitionResult {
  const raw = asRecord(value);
  const confidence = CONFIDENCES.includes(raw.confidence as CodeIntelConfidence)
    ? (raw.confidence as CodeIntelConfidence)
    : "exact";
  const source = SOURCES.includes(raw.source as CodeIntelSource)
    ? (raw.source as CodeIntelSource)
    : "index";
  return { locations: asLocations(raw.locations), confidence, source };
}

export function normalizeReferenceResult(value: unknown): ReferenceResult {
  const raw = asRecord(value);
  return {
    symbol: asString(raw.symbol),
    locations: asLocations(raw.locations),
    truncated: asBoolean(raw.truncated),
  };
}

export function normalizeOutlineResult(value: unknown, path: string): OutlineResult {
  const raw = asRecord(value);
  return { path: asString(raw.path, path), symbols: asSymbols(raw.symbols) };
}

export function normalizeWorkspaceSymbolsResult(value: unknown): WorkspaceSymbolsResult {
  const raw = asRecord(value);
  return {
    symbols: asWorkspaceSymbols(raw.symbols),
    building: asBoolean(raw.building),
    truncated: asBoolean(raw.truncated),
  };
}

export function normalizeDependencyTree(
  value: unknown,
  root: string,
): DependencyTree {
  const raw = asRecord(value);
  const nodes = Array.isArray(raw.nodes)
    ? raw.nodes.flatMap((entry) => {
        const node = asNode(entry);
        return node ? [node] : [];
      })
    : [];
  const edges = Array.isArray(raw.edges)
    ? raw.edges.flatMap((entry) => {
        const edge = asEdge(entry);
        return edge ? [edge] : [];
      })
    : [];
  return {
    root: asString(raw.root, root),
    nodes,
    edges,
    truncated: asBoolean(raw.truncated),
  };
}

export async function codeIntelStatus(projectPath: string): Promise<CodeIntelStatus> {
  const project = requireNonEmpty(projectPath, "projectPath");
  const raw = await invoke<unknown>("code_intel_status", { projectPath: project });
  return normalizeStatus(raw, project);
}

export async function codeIntelReindex(projectPath: string): Promise<CodeIntelStatus> {
  const project = requireNonEmpty(projectPath, "projectPath");
  const raw = await invoke<unknown>("code_intel_reindex", { projectPath: project });
  return normalizeStatus(raw, project);
}

export async function codeIntelCancel(projectPath: string): Promise<void> {
  const project = requireNonEmpty(projectPath, "projectPath");
  await invoke("code_intel_cancel", { projectPath: project });
}

export async function codeIntelOutline(
  projectPath: string,
  path: string,
): Promise<OutlineResult> {
  const project = requireNonEmpty(projectPath, "projectPath");
  const relativePath = requireNonEmpty(path, "path");
  const raw = await invoke<unknown>("code_intel_outline", {
    projectPath: project,
    path: relativePath,
  });
  return normalizeOutlineResult(raw, relativePath);
}

export async function codeIntelWorkspaceSymbols(
  input: WorkspaceSymbolsInput,
): Promise<WorkspaceSymbolsResult> {
  const projectPath = requireNonEmpty(input.projectPath, "projectPath");
  if (typeof input.query !== "string" || input.query.length > 200) {
    throw new Error("codeIntel: query must be a string of at most 200 characters");
  }
  const limit = Number.isInteger(input.limit)
    ? Math.min(200, Math.max(1, input.limit as number))
    : 100;
  const raw = await invoke<unknown>("code_intel_workspace_symbols", {
    projectPath,
    query: input.query.trim(),
    limit,
  });
  return normalizeWorkspaceSymbolsResult(raw);
}

export async function codeIntelDefinition(
  input: DefinitionInput,
): Promise<DefinitionResult> {
  const raw = await invoke<unknown>("code_intel_definition", normalizeDefinitionInput(input));
  return normalizeDefinitionResult(raw);
}

export async function codeIntelReferences(
  input: ReferenceInput,
): Promise<ReferenceResult> {
  const raw = await invoke<unknown>("code_intel_references", normalizeReferenceInput(input));
  return normalizeReferenceResult(raw);
}

export async function codeIntelDependencyTree(
  input: DependencyTreeInput,
): Promise<DependencyTree> {
  const normalized = normalizeDependencyTreeInput(input);
  const raw = await invoke<unknown>("code_intel_dependency_tree", normalized);
  return normalizeDependencyTree(raw, normalized.path);
}
