/**
 * Code-intelligence DTOs mirroring the Rust host commands in `code_intel`.
 *
 * Positions are 1-based; columns count UTF-16 code units (the LSP default).
 * `source` tells the UI whether a result came from the semantic layer (`lsp`)
 * or the syntax index (`index`), so mixed results never lie about provenance.
 */

export type CodeIntelSource = "index" | "lsp";

export type CodeIntelConfidence = "exact" | "import" | "name-match" | "ambiguous";

export type CodeIntelLocation = {
  path: string;
  line: number;
  column: number;
  source?: CodeIntelSource;
  endLine?: number;
  endColumn?: number;
};

export type DefinitionResult = {
  locations: CodeIntelLocation[];
  confidence: CodeIntelConfidence;
  source: CodeIntelSource;
};

export type ReferenceResult = {
  symbol: string;
  locations: CodeIntelLocation[];
  truncated: boolean;
};

export type OutlineSymbol = {
  name: string;
  kind: string;
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
  exported: boolean;
  children: OutlineSymbol[];
};

export type OutlineResult = {
  path: string;
  symbols: OutlineSymbol[];
};

export type WorkspaceSymbol = {
  name: string;
  kind: string;
  path: string;
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
  exported: boolean;
};

export type WorkspaceSymbolsResult = {
  symbols: WorkspaceSymbol[];
  building: boolean;
  truncated: boolean;
};

export type WorkspaceSymbolsInput = {
  projectPath: string;
  query: string;
  limit?: number;
};

export type DependencyDirection = "both" | "imports" | "importedBy";

export type DependencyNode = {
  path: string;
  language?: string | null;
  kind: "file";
};

export type DependencyEdge = {
  fromPath: string;
  /** Null when the specifier did not resolve inside the project. */
  toPath: string | null;
  specifier: string;
  kind: string;
  line: number;
  resolved: boolean;
};

export type DependencyTree = {
  root: string;
  nodes: DependencyNode[];
  edges: DependencyEdge[];
  truncated: boolean;
};

export type CodeIntelStatus = {
  projectPath: string;
  root: string;
  dbPath: string;
  schemaVersion: number;
  indexedFiles: number;
  symbolCount: number;
  importCount: number;
  lastBuildMs: number;
  lastAccessMs: number;
  building: boolean;
  truncated: boolean;
  languages: string[];
};

export type DefinitionInput = {
  projectPath: string;
  path: string;
  line: number;
  column: number;
  /** In-memory editor draft; omitted means the host reads the file from disk. */
  text?: string;
};

export type ReferenceInput = {
  projectPath: string;
  path: string;
  line: number;
  column: number;
};

export type DependencyTreeInput = {
  projectPath: string;
  path: string;
  depth?: number;
  direction?: DependencyDirection;
};
