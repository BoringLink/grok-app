import type {
  DependencyDirection,
  DependencyEdge,
  DependencyTree,
} from "./types";

export type DependencyPathKey = (path: string | null | undefined) => string;

export type TraversedDependencyEdge = {
  edge: DependencyEdge;
  targetPath: string;
};

export type DependencyLayer = {
  depth: number;
  edges: TraversedDependencyEdge[];
};

export type PreparedDependencyEdges = {
  edges: DependencyEdge[];
  truncated: boolean;
};

export type DependencyTreeLimits = {
  maxNodes?: number;
  maxEdges?: number;
};

const MAX_DEPENDENCY_NODES = 200;
const MAX_DEPENDENCY_EDGES = 400;

function edgeIdentity(edge: DependencyEdge, key: DependencyPathKey): string {
  return JSON.stringify([
    key(edge.fromPath),
    key(edge.toPath),
    edge.specifier,
    edge.kind,
    edge.line,
    edge.resolved,
  ]);
}

function compareEdges(
  left: DependencyEdge,
  right: DependencyEdge,
  key: DependencyPathKey,
): number {
  return (
    key(left.fromPath).localeCompare(key(right.fromPath)) ||
    key(left.toPath).localeCompare(key(right.toPath)) ||
    left.line - right.line ||
    left.specifier.localeCompare(right.specifier) ||
    left.kind.localeCompare(right.kind) ||
    Number(left.resolved) - Number(right.resolved) ||
    left.fromPath.localeCompare(right.fromPath) ||
    (left.toPath ?? "").localeCompare(right.toPath ?? "")
  );
}

export function uniqueDependencyEdges(
  edges: readonly DependencyEdge[],
  key: DependencyPathKey,
): DependencyEdge[] {
  const seen = new Set<string>();
  return [...edges]
    .sort((left, right) => compareEdges(left, right, key))
    .filter((edge) => {
      const identity = edgeIdentity(edge, key);
      if (seen.has(identity)) return false;
      seen.add(identity);
      return true;
    });
}

export function prepareDependencyTree(
  tree: Pick<DependencyTree, "edges" | "truncated">,
  root: string,
  key: DependencyPathKey,
  limits: DependencyTreeLimits = {},
): PreparedDependencyEdges {
  const maxNodes = Math.max(
    1,
    Number.isFinite(limits.maxNodes)
      ? Math.floor(limits.maxNodes as number)
      : MAX_DEPENDENCY_NODES,
  );
  const maxEdges = Math.max(
    0,
    Number.isFinite(limits.maxEdges)
      ? Math.floor(limits.maxEdges as number)
      : MAX_DEPENDENCY_EDGES,
  );
  const uniqueEdges = uniqueDependencyEdges(tree.edges, key);
  const nodes = new Set([key(root)]);
  const edges: DependencyEdge[] = [];
  let truncated = tree.truncated;

  for (const edge of uniqueEdges) {
    if (edges.length >= maxEdges) {
      truncated = true;
      break;
    }

    const newNodes = [key(edge.fromPath), key(edge.toPath)].filter(
      (path): path is string => !!path && !nodes.has(path),
    );
    const additionalNodes = new Set(newNodes);
    if (nodes.size + additionalNodes.size > maxNodes) {
      truncated = true;
      continue;
    }

    edges.push(edge);
    additionalNodes.forEach((path) => nodes.add(path));
  }

  return {
    edges,
    truncated: truncated || edges.length < uniqueEdges.length,
  };
}

export function dependencyCount(
  edges: readonly DependencyEdge[],
  root: string,
  key: DependencyPathKey,
): number {
  const uniqueEdges = uniqueDependencyEdges(edges, key);
  const imports = uniqueEdges.filter((edge) => key(edge.fromPath) === root).length;
  const importedBy = uniqueEdges.filter((edge) => key(edge.toPath) === root).length;
  return imports || importedBy;
}

function compareTraversedEdges(
  left: TraversedDependencyEdge,
  right: TraversedDependencyEdge,
  key: DependencyPathKey,
): number {
  return (
    key(left.targetPath).localeCompare(key(right.targetPath)) ||
    left.edge.line - right.edge.line ||
    key(left.edge.fromPath).localeCompare(key(right.edge.fromPath)) ||
    left.edge.specifier.localeCompare(right.edge.specifier) ||
    left.edge.kind.localeCompare(right.edge.kind)
  );
}

export function adjacentDependencyEdges(
  path: string,
  edges: readonly DependencyEdge[],
  direction: DependencyDirection,
  key: DependencyPathKey,
): TraversedDependencyEdge[] {
  const normalizedPath = key(path);
  const adjacent = uniqueDependencyEdges(edges, key).flatMap((edge) => {
    if (
      (direction === "both" || direction === "imports") &&
      key(edge.fromPath) === normalizedPath &&
      edge.toPath
    ) {
      return [{ edge, targetPath: edge.toPath }];
    }
    if (
      (direction === "both" || direction === "importedBy") &&
      key(edge.toPath) === normalizedPath
    ) {
      return [{ edge, targetPath: edge.fromPath }];
    }
    return [];
  });

  return adjacent.sort((left, right) =>
    compareTraversedEdges(left, right, key),
  );
}

export function dependencyLayers(
  root: string,
  edges: readonly DependencyEdge[],
  depth: number,
  direction: DependencyDirection,
  key: DependencyPathKey,
): DependencyLayer[] {
  const maxDepth = Number.isFinite(depth) ? Math.max(0, Math.floor(depth)) : 0;
  const normalizedRoot = key(root);
  if (!normalizedRoot || maxDepth === 0) return [];

  const uniqueEdges = uniqueDependencyEdges(edges, key);
  const visited = new Set([normalizedRoot]);
  let frontier = [normalizedRoot];
  const layers: DependencyLayer[] = [];

  for (let layerDepth = 1; layerDepth <= maxDepth; layerDepth += 1) {
    const candidates = frontier
      .flatMap((path) =>
        adjacentDependencyEdges(path, uniqueEdges, direction, key).filter(
          ({ targetPath }) => !visited.has(key(targetPath)),
        ),
      )
      .sort((left, right) => compareTraversedEdges(left, right, key));
    const nextPaths = [
      ...new Set(candidates.map(({ targetPath }) => key(targetPath))),
    ];
    nextPaths.forEach((path) => visited.add(path));
    layers.push({ depth: layerDepth, edges: candidates });
    frontier = nextPaths;
  }

  return layers;
}
