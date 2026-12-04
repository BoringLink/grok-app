import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { IconClose, IconGitBranch, IconSearch } from "@/components/icons";
import { Tip } from "@/components/ui/tooltip";
import type { MessageKey } from "@/i18n";
import * as codeIntelApi from "@/lib/codeIntel/api";
import { toProjectRelative } from "@/lib/codeIntel/paths";
import type {
  CodeIntelLocation,
  DependencyDirection,
  DependencyEdge,
  DependencyTree,
} from "@/lib/codeIntel/types";

type Translate = (key: MessageKey, vars?: Record<string, string>) => string;

type FileDependencyTreeProps = {
  tr: Translate;
  projectPath: string;
  path: string;
  onOpenLocation: (location: CodeIntelLocation) => void;
  onSearchInProject: (specifier: string) => void;
};

type TraversedEdge = {
  edge: DependencyEdge;
  targetPath: string | null;
};

type DependencyLayer = {
  depth: number;
  edges: TraversedEdge[];
};

const INDEX_POLL_INTERVAL_MS = 1_000;
const SUPPORTED_EXTENSIONS = new Set([
  "ts",
  "tsx",
  "mts",
  "cts",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "py",
  "pyi",
  "rs",
  "go",
]);
const DIRECTIONS: readonly DependencyDirection[] = [
  "both",
  "imports",
  "importedBy",
];

export function isCodeIntelDependencyPathSupported(path: string): boolean {
  const extension = path.split("/").at(-1)?.split(".").at(-1)?.toLowerCase();
  return !!extension && SUPPORTED_EXTENSIONS.has(extension);
}

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+$/, "");
}

function isBuildingError(error: unknown): boolean {
  return /index(?: is)? (?:building|busy)|indexing|build in progress/i.test(
    String(error ?? ""),
  );
}

function isUnsupportedError(error: unknown): boolean {
  return /unsupported|unknown language|language not/i.test(String(error ?? ""));
}

/**
 * Host dependency edges carry absolute paths in the host's canonical spelling,
 * while the project root may keep a symlinked spelling (macOS `/var` vs
 * `/private/var`). Compare project-relative keys instead of absolute strings.
 */
type PathKey = (path: string | null | undefined) => string;

function projectPathKey(projectPath: string): PathKey {
  return (path) => {
    if (!path) return "";
    const relative = toProjectRelative(projectPath, path);
    return normalizePath(relative ?? path);
  };
}

function dependencyCount(
  tree: DependencyTree | null,
  root: string,
  key: PathKey,
): number | null {
  if (!tree) return null;
  const imports = tree.edges.filter(
    (edge) => key(edge.fromPath) === root,
  ).length;
  const importedBy = tree.edges.filter(
    (edge) => key(edge.toPath) === root,
  ).length;
  return imports || importedBy;
}

function adjacentEdges(
  path: string,
  edges: readonly DependencyEdge[],
  direction: DependencyDirection,
  key: PathKey,
): TraversedEdge[] {
  const normalizedPath = normalizePath(path);
  const outgoing =
    direction === "both" || direction === "imports"
      ? edges
          .filter(
            (edge) => key(edge.fromPath) === normalizedPath && edge.toPath,
          )
          .map((edge) => ({ edge, targetPath: edge.toPath }))
      : [];
  const incoming =
    direction === "both" || direction === "importedBy"
      ? edges
          .filter((edge) => key(edge.toPath) === normalizedPath)
          .map((edge) => ({ edge, targetPath: edge.fromPath }))
      : [];
  return [...outgoing, ...incoming];
}

function dependencyLayers(
  root: string,
  tree: DependencyTree,
  depth: number,
  direction: DependencyDirection,
  key: PathKey,
): DependencyLayer[] {
  const visited = new Set([normalizePath(root)]);
  let frontier = [root];
  const layers: DependencyLayer[] = [];

  for (let layerDepth = 1; layerDepth <= depth; layerDepth += 1) {
    const candidates = frontier.flatMap((path) =>
      adjacentEdges(path, tree.edges, direction, key).filter(
        ({ targetPath }) =>
          targetPath != null && !visited.has(key(targetPath)),
      ),
    );
    const nextPaths = [
      ...new Set(
        candidates
          .map(({ targetPath }) => targetPath)
          .filter((targetPath): targetPath is string => targetPath != null)
          .map(key),
      ),
    ];
    nextPaths.forEach((path) => visited.add(path));
    layers.push({ depth: layerDepth, edges: candidates });
    frontier = nextPaths;
  }

  return layers;
}

function relativeDisplayPath(projectPath: string, path: string): string {
  const relative = toProjectRelative(projectPath, path);
  return relative ? relative : normalizePath(path);
}

function targetForEdge(
  edge: DependencyEdge,
  currentPathKey: string,
  key: PathKey,
): string | null {
  if (key(edge.fromPath) === normalizePath(currentPathKey)) {
    return edge.toPath;
  }
  return edge.fromPath;
}

function locationForEdge(
  edge: DependencyEdge,
  targetPath: string,
  key: PathKey,
): CodeIntelLocation {
  const opensResolvedTarget =
    edge.toPath != null && key(edge.toPath) === key(targetPath);
  return {
    path: targetPath,
    line: opensResolvedTarget ? 1 : edge.line,
    column: 1,
  };
}

export function FileDependencyTree({
  tr,
  projectPath,
  path,
  onOpenLocation,
  onSearchInProject,
}: FileDependencyTreeProps) {
  const key = useMemo(() => projectPathKey(projectPath), [projectPath]);
  const rootKey = useMemo(
    () => key(toProjectRelative(projectPath, path) ?? path),
    [key, path, projectPath],
  );
  const identity = `${projectPath}\u0000${path}`;
  const requestSequence = useRef(0);
  const statusSequence = useRef(0);
  const loadedIdentity = useRef<string | null>(null);
  const wasBuilding = useRef(false);
  const requestBusyRef = useRef(false);
  const indexBuildingRef = useRef(false);
  const [open, setOpen] = useState(false);
  const [tree, setTree] = useState<DependencyTree | null>(null);
  const [depth, setDepth] = useState(1);
  const [direction, setDirection] = useState<DependencyDirection>("both");
  const [requestBusy, setRequestBusy] = useState(false);
  const [indexBuilding, setIndexBuilding] = useState(false);
  const [indexedFiles, setIndexedFiles] = useState(0);
  const [pollVersion, setPollVersion] = useState(0);
  const [retryAfterBuilding, setRetryAfterBuilding] = useState(false);
  const [unsupported, setUnsupported] = useState(false);
  const [failed, setFailed] = useState(false);

  const requestTree = useCallback(
    async (
      nextDepth: number,
      nextDirection: DependencyDirection,
    ): Promise<void> => {
      if (indexBuildingRef.current || requestBusyRef.current) return;
      const sequence = ++requestSequence.current;
      loadedIdentity.current = identity;
      requestBusyRef.current = true;
      setDepth(nextDepth);
      setDirection(nextDirection);
      setRequestBusy(true);
      setFailed(false);
      setRetryAfterBuilding(false);
      try {
        const result = await codeIntelApi.codeIntelDependencyTree({
          projectPath,
          path,
          depth: nextDepth,
          direction: nextDirection,
        });
        if (sequence !== requestSequence.current) return;
        setTree(result);
        setUnsupported(false);
      } catch (error) {
        if (sequence !== requestSequence.current) return;
        if (isBuildingError(error)) {
          wasBuilding.current = true;
          indexBuildingRef.current = true;
          setIndexBuilding(true);
          setRetryAfterBuilding(false);
          setPollVersion((current) => current + 1);
        } else if (isUnsupportedError(error)) {
          setUnsupported(true);
        } else {
          console.error("[code-intel] dependency tree request failed", error);
          setFailed(true);
        }
      } finally {
        if (sequence === requestSequence.current) {
          requestBusyRef.current = false;
          setRequestBusy(false);
        }
      }
    },
    [identity, path, projectPath],
  );

  useEffect(() => {
    requestSequence.current += 1;
    requestBusyRef.current = false;
    indexBuildingRef.current = false;
    loadedIdentity.current = null;
    wasBuilding.current = false;
    setOpen(false);
    setTree(null);
    setDepth(1);
    setDirection("both");
    setRequestBusy(false);
    setIndexBuilding(false);
    setIndexedFiles(0);
    setRetryAfterBuilding(false);
    setUnsupported(false);
    setFailed(false);
    return () => {
      requestSequence.current += 1;
      statusSequence.current += 1;
    };
  }, [identity]);

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const sequence = ++statusSequence.current;

    const checkStatus = async () => {
      try {
        const status = await codeIntelApi.codeIntelStatus(projectPath);
        if (!active || sequence !== statusSequence.current) return;
        indexBuildingRef.current = status.building;
        setIndexBuilding(status.building);
        setIndexedFiles(status.indexedFiles);
        if (status.building) {
          wasBuilding.current = true;
          timer = setTimeout(checkStatus, INDEX_POLL_INTERVAL_MS);
          return;
        }
        if (wasBuilding.current) {
          wasBuilding.current = false;
          setRetryAfterBuilding(true);
          return;
        }
        if (loadedIdentity.current !== identity && !unsupported) {
          void requestTree(1, "both");
        }
      } catch (error) {
        if (!active || sequence !== statusSequence.current) return;
        console.warn("[code-intel] dependency index status unavailable", error);
        if (wasBuilding.current) {
          wasBuilding.current = false;
          indexBuildingRef.current = false;
          setIndexBuilding(false);
          setRetryAfterBuilding(true);
          return;
        }
        if (loadedIdentity.current !== identity && !unsupported) {
          void requestTree(1, "both");
        }
      }
    };

    void checkStatus();
    return () => {
      active = false;
      if (timer !== null) clearTimeout(timer);
    };
  }, [identity, pollVersion, projectPath, requestTree, unsupported]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open]);

  const count = useMemo(
    () => dependencyCount(tree, rootKey, key),
    [key, rootKey, tree],
  );
  const rootImports = useMemo(
    () => tree?.edges.filter((edge) => key(edge.fromPath) === rootKey) ?? [],
    [key, rootKey, tree],
  );
  const importedBy = useMemo(() => {
    const matches =
      tree?.edges.filter((edge) => key(edge.toPath) === rootKey) ?? [];
    const grouped = new Map<string, DependencyEdge[]>();
    matches.forEach((edge) => {
      const current = grouped.get(edge.fromPath) ?? [];
      current.push(edge);
      grouped.set(edge.fromPath, current);
    });
    return [...grouped.entries()].sort(([left], [right]) =>
      left.localeCompare(right),
    );
  }, [key, rootKey, tree]);
  const layers = useMemo(
    () =>
      tree
        ? dependencyLayers(rootKey, tree, depth, direction, key).filter(
            (layer) => layer.depth > 1 && layer.edges.length > 0,
          )
        : [],
    [depth, direction, key, rootKey, tree],
  );
  const showImports = direction !== "importedBy";
  const showImportedBy = direction !== "imports";
  const unresolved = rootImports.filter((edge) => !edge.resolved);
  const openEdgeLocation = (edge: DependencyEdge) => {
    const targetPath = targetForEdge(edge, rootKey, key);
    if (!targetPath) return;
    onOpenLocation(locationForEdge(edge, targetPath, key));
  };

  const directionLabel = (value: DependencyDirection): MessageKey => {
    if (value === "imports") return "codeIntel.dependencies.imports";
    if (value === "importedBy") return "codeIntel.dependencies.importedBy";
    return "codeIntel.dependencies.both";
  };

  return (
    <>
      <Tip label={tr("codeIntel.dependencies.title")}>
        <button
          type="button"
          className={"chrome-btn rp-dependency-trigger" + (open ? " is-on" : "")}
          aria-label={tr("codeIntel.dependencies.title")}
          aria-expanded={open}
          aria-controls="files-dependency-drawer"
          data-testid="files-dependency-toggle"
          disabled={indexBuilding || requestBusy || unsupported}
          onClick={() => setOpen((current) => !current)}
        >
          <IconGitBranch size={15} />
          {count !== null ? (
            <span className="rp-dependency-trigger__count">{count}</span>
          ) : null}
        </button>
      </Tip>

      {open ? (
        <div className="rp-dependency-overlay" data-testid="files-dependency-overlay">
          <button
            type="button"
            className="rp-dependency-overlay__scrim"
            aria-label={tr("codeIntel.dependencies.close")}
            tabIndex={-1}
            onClick={() => setOpen(false)}
          />
          <aside
            id="files-dependency-drawer"
            className="rp-dependency-drawer"
            role="dialog"
            aria-modal="false"
            aria-labelledby="files-dependency-title"
            data-testid="files-dependency-drawer"
            onMouseDown={(event) => event.stopPropagation()}
          >
            <header className="rp-dependency-drawer__header">
              <h2 id="files-dependency-title">{tr("codeIntel.dependencies.title")}</h2>
              <button
                type="button"
                className="chrome-btn"
                aria-label={tr("codeIntel.dependencies.close")}
                data-testid="files-dependency-close"
                onClick={() => setOpen(false)}
              >
                <IconClose size={15} />
              </button>
            </header>
            <div
              className="rp-dependency-drawer__directions"
              role="group"
              aria-label={tr("codeIntel.dependencies.direction")}
            >
              {DIRECTIONS.map((value) => (
                <button
                  key={value}
                  type="button"
                  className={direction === value ? "is-active" : ""}
                  aria-pressed={direction === value}
                  disabled={requestBusy || indexBuilding}
                  onClick={() => void requestTree(depth, value)}
                >
                  {tr(directionLabel(value))}
                </button>
              ))}
            </div>
            <div className="rp-dependency-drawer__content">
              {indexBuilding ? (
                <div className="rp-dependency-drawer__message" role="status">
                  {tr("codeIntel.dependencies.indexingProgress", {
                    count: String(indexedFiles),
                  })}
                </div>
              ) : unsupported ? (
                <div className="rp-dependency-drawer__message" role="status">
                  {tr("codeIntel.statusUnsupported")}
                </div>
              ) : retryAfterBuilding ? (
                <div className="rp-dependency-drawer__message" role="status">
                  <p>{tr("codeIntel.dependencies.indexingComplete")}</p>
                  <button
                    type="button"
                    className="btn btn--ghost btn--sm"
                    disabled={requestBusy}
                    onClick={() => void requestTree(depth, direction)}
                  >
                    {tr("codeIntel.dependencies.retry")}
                  </button>
                </div>
              ) : requestBusy ? (
                <div className="rp-dependency-drawer__message" role="status">
                  {tr("codeIntel.dependencies.loading")}
                </div>
              ) : failed ? (
                <div className="rp-dependency-drawer__message" role="alert">
                  <p>{tr("codeIntel.dependencies.error")}</p>
                  <button
                    type="button"
                    className="btn btn--ghost btn--sm"
                    onClick={() => void requestTree(depth, direction)}
                  >
                    {tr("codeIntel.dependencies.retry")}
                  </button>
                </div>
              ) : tree ? (
                <>
                  {showImports ? (
                    <section className="rp-dependency-group">
                      <h3>{tr("codeIntel.dependencies.imports")}</h3>
                      {rootImports.length === 0 ? (
                        <p className="rp-dependency-group__empty">
                          {tr("codeIntel.dependencies.empty")}
                        </p>
                      ) : (
                        rootImports.map((edge, index) => (
                          <div
                            className="rp-dependency-row"
                            key={`${edge.fromPath}:${edge.line}:${edge.specifier}:${index}`}
                            data-testid="files-dependency-import"
                          >
                            {edge.resolved && edge.toPath ? (
                              <button
                                type="button"
                                className="rp-dependency-row__open"
                                title={edge.toPath}
                                onClick={() => openEdgeLocation(edge)}
                              >
                                <span className="rp-dependency-row__path">
                                  {relativeDisplayPath(projectPath, edge.toPath)}
                                </span>
                                <span className="rp-dependency-row__meta">
                                  <span>{edge.specifier}</span>
                                  <span>{tr("codeIntel.dependencies.line", { line: String(edge.line) })}</span>
                                  <span>{tr("codeIntel.dependencies.resolved")}</span>
                                </span>
                              </button>
                            ) : (
                              <div className="rp-dependency-row__static">
                                <span className="rp-dependency-row__path">
                                  {edge.specifier}
                                </span>
                                <span className="rp-dependency-row__meta">
                                  <span>{tr("codeIntel.dependencies.line", { line: String(edge.line) })}</span>
                                  <span>{tr("codeIntel.dependencies.unresolvedState")}</span>
                                </span>
                              </div>
                            )}
                          </div>
                        ))
                      )}
                    </section>
                  ) : null}

                  {showImportedBy ? (
                    <section className="rp-dependency-group">
                      <h3>{tr("codeIntel.dependencies.importedBy")}</h3>
                      {importedBy.length === 0 ? (
                        <p className="rp-dependency-group__empty">
                          {tr("codeIntel.dependencies.noneImportedBy")}
                        </p>
                      ) : (
                        importedBy.map(([sourcePath, hits]) => {
                          const first = hits.reduce((earliest, edge) =>
                            edge.line < earliest.line ? edge : earliest,
                          );
                          return (
                            <button
                              key={sourcePath}
                              type="button"
                              className="rp-dependency-row__open"
                              title={sourcePath}
                              data-testid="files-dependency-imported-by"
                              onClick={() => openEdgeLocation(first)}
                            >
                              <span className="rp-dependency-row__path">
                                {relativeDisplayPath(projectPath, sourcePath)}
                              </span>
                              <span className="rp-dependency-row__meta">
                                <span>
                                  {tr("codeIntel.dependencies.hitCount", {
                                    count: String(hits.length),
                                  })}
                                </span>
                                <span>{tr("codeIntel.dependencies.line", { line: String(first.line) })}</span>
                              </span>
                            </button>
                          );
                        })
                      )}
                    </section>
                  ) : null}

                  {showImports && unresolved.length > 0 ? (
                    <section className="rp-dependency-group">
                      <h3>{tr("codeIntel.dependencies.unresolved")}</h3>
                      {unresolved.map((edge, index) => (
                        <div
                          className="rp-dependency-row rp-dependency-row--unresolved"
                          key={`${edge.line}:${edge.specifier}:${index}`}
                        >
                          <span className="rp-dependency-row__path">{edge.specifier}</span>
                          <span className="rp-dependency-row__meta">
                            {tr("codeIntel.dependencies.line", { line: String(edge.line) })}
                          </span>
                          <button
                            type="button"
                            className="rp-dependency-row__search"
                            onClick={() => onSearchInProject(edge.specifier)}
                          >
                            <IconSearch size={13} />
                            {tr("codeIntel.dependencies.searchInProject")}
                          </button>
                        </div>
                      ))}
                    </section>
                  ) : null}

                  {layers.length > 0 ? (
                    <section className="rp-dependency-group">
                      <h3>{tr("codeIntel.dependencies.expanded")}</h3>
                      {layers.map((layer) => (
                        <div key={layer.depth} className="rp-dependency-layer">
                          <h4>
                            {tr("codeIntel.dependencies.layer", {
                              depth: String(layer.depth),
                            })}
                          </h4>
                          {layer.edges.map(({ edge, targetPath }, index) => (
                            <div
                              key={`${edge.fromPath}:${edge.line}:${edge.specifier}:${index}`}
                              className="rp-dependency-row"
                            >
                              {targetPath ? (
                                <button
                                  type="button"
                                  className="rp-dependency-row__open"
                                  title={targetPath}
                                  onClick={() =>
                                    onOpenLocation(
                                      locationForEdge(edge, targetPath, key),
                                    )
                                  }
                                >
                                  <span className="rp-dependency-row__path">
                                    {relativeDisplayPath(projectPath, targetPath)}
                                  </span>
                                  <span className="rp-dependency-row__meta">
                                    <span>{edge.specifier}</span>
                                    <span>{tr("codeIntel.dependencies.line", { line: String(edge.line) })}</span>
                                    <span>
                                      {edge.resolved
                                        ? tr("codeIntel.dependencies.resolved")
                                        : tr("codeIntel.dependencies.unresolvedState")}
                                    </span>
                                  </span>
                                </button>
                              ) : (
                                <div className="rp-dependency-row__static">
                                  <span className="rp-dependency-row__path">
                                    {edge.specifier}
                                  </span>
                                  <span className="rp-dependency-row__meta">
                                    {tr("codeIntel.dependencies.unresolvedState")}
                                  </span>
                                </div>
                              )}
                            </div>
                          ))}
                        </div>
                      ))}
                    </section>
                  ) : null}

                  {tree.truncated ? (
                    <p className="rp-dependency-drawer__notice" role="status">
                      {tr("codeIntel.dependencies.truncated")}
                    </p>
                  ) : null}
                </>
              ) : null}
            </div>
            {tree && !failed && !retryAfterBuilding && !indexBuilding && !unsupported ? (
              <footer className="rp-dependency-drawer__footer">
                {depth < codeIntelApi.DEPENDENCY_DEPTH_MAX ? (
                  <button
                    type="button"
                    className="btn btn--ghost btn--sm"
                    disabled={requestBusy}
                    onClick={() => void requestTree(depth + 1, direction)}
                  >
                    {tr(
                      depth === 1
                        ? "codeIntel.dependencies.expand"
                        : "codeIntel.dependencies.expandTo",
                      depth === 1 ? undefined : { depth: String(depth + 1) },
                    )}
                  </button>
                ) : null}
                {depth > 1 ? (
                  <button
                    type="button"
                    className="btn btn--ghost btn--sm"
                    disabled={requestBusy}
                    onClick={() => void requestTree(1, direction)}
                  >
                    {tr("codeIntel.dependencies.collapse")}
                  </button>
                ) : null}
              </footer>
            ) : null}
          </aside>
        </div>
      ) : null}
    </>
  );
}
