import { useEffect, useMemo, useState, type ReactNode } from "react";
import { DefinitionPicker } from "@/components/code-intel/DefinitionPicker";
import type { MessageKey } from "@/i18n";
import { codeIntelWorkspaceSymbols } from "@/lib/codeIntel/api";
import type { CodeIntelLocation, WorkspaceSymbol } from "@/lib/codeIntel/types";

const SEARCH_DEBOUNCE_MS = 160;
const SYMBOL_LIMIT = 100;
const SEARCH_ERROR: MessageKey = "codeIntel.workspaceSymbolsFailed";

export type WorkspaceSymbolsPickerProps = {
  open: boolean;
  projectPath: string;
  indexEnabled: boolean;
  initialQuery: string;
  tr: (key: MessageKey) => string;
  onSelect: (location: CodeIntelLocation) => void;
  onClose: () => void;
};

export function WorkspaceSymbolsPicker({
  open,
  projectPath,
  indexEnabled,
  initialQuery,
  tr,
  onSelect,
  onClose,
}: WorkspaceSymbolsPickerProps): ReactNode {
  const [query, setQuery] = useState(initialQuery);
  const [symbols, setSymbols] = useState<WorkspaceSymbol[]>([]);
  const [loading, setLoading] = useState(false);
  const [building, setBuilding] = useState(false);
  const [truncated, setTruncated] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!open) return;
    setQuery(initialQuery);
    setSymbols([]);
  }, [initialQuery, open]);

  useEffect(() => {
    if (!open || !indexEnabled) return;
    let cancelled = false;
    let debounceTimer = 0;
    let pollTimer = 0;
    let pollCount = 0;
    const search = async () => {
      if (cancelled) return;
      setLoading(true);
      setFailed(false);
      try {
        const result = await codeIntelWorkspaceSymbols({
          projectPath,
          query,
          limit: SYMBOL_LIMIT,
        });
        if (cancelled) return;
        setSymbols(result.symbols);
        setBuilding(result.building);
        setTruncated(result.truncated);
        if (result.building && pollCount < 60) {
          pollCount += 1;
          pollTimer = window.setTimeout(() => void search(), 1_000);
        }
      } catch (error) {
        if (cancelled) return;
        console.error("[code-intel] workspace symbol search failed", error);
        setSymbols([]);
        setBuilding(false);
        setTruncated(false);
        setFailed(true);
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    debounceTimer = window.setTimeout(() => void search(), SEARCH_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(debounceTimer);
      window.clearTimeout(pollTimer);
    };
  }, [indexEnabled, open, projectPath, query]);

  const locations = useMemo(
    () =>
      symbols.map((symbol) => ({
        path: symbol.path,
        line: symbol.line,
        column: symbol.column,
        endLine: symbol.endLine,
        endColumn: symbol.endColumn,
        source: "index" as const,
      })),
    [symbols],
  );

  return (
    <DefinitionPicker
      open={open}
      title={tr("codeIntel.workspaceSymbolsTitle")}
      locations={locations}
      kinds={symbols.map((symbol) => symbol.kind)}
      labels={symbols.map((symbol) => symbol.name)}
      source="index"
      searchQuery={query}
      searchPlaceholder={tr("codeIntel.workspaceSymbolsSearch")}
      onSearchQueryChange={setQuery}
      searching={loading}
      searchError={failed ? SEARCH_ERROR : undefined}
      notice={building ? tr("codeIntel.statusBuilding") : undefined}
      truncated={truncated}
      emptyMessage={tr("codeIntel.workspaceSymbolsEmpty")}
      tr={tr}
      onSelect={onSelect}
      onClose={onClose}
    />
  );
}
