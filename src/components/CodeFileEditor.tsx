/** Syntax-highlighted code file editor (CodeMirror 6). */

import { useCallback, useEffect, useRef, type ReactNode } from "react";
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
} from "@codemirror/commands";
import {
  bracketMatching,
  indentUnit,
} from "@codemirror/language";
import { highlightSelectionMatches, searchKeymap } from "@codemirror/search";
import { Compartment, EditorState, Facet, StateField } from "@codemirror/state";
import { lintGutter, linter, setDiagnostics } from "@codemirror/lint";
import {
  Decoration,
  drawSelection,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  type DecorationSet,
} from "@codemirror/view";
import {
  codeEditorLangId,
  codeEditorLanguageExtension,
} from "@/lib/codeEditorLang";
import {
  codeEditorThemeExtensions,
  readCodeEditorTheme,
} from "@/lib/codeEditorTheme";
import { findFileTextMatches } from "@/lib/filesFind";
import { findSeedFromSelection } from "@/lib/findSeed";
import { useFindSession } from "@/hooks/useFindSession";
import { ChatFindBar, type ChatFindBarLabels } from "@/components/ChatFindBar";
import { matchGlobalShortcut } from "@/lib/shortcuts";
import { codeIntelDefinition, codeIntelOutline, codeIntelReferences } from "@/lib/codeIntel/api";
import {
  createCodeIntelExtension,
  type CodeIntelHover,
  type CodeIntelRequest,
} from "@/lib/codeIntel/cmExtension";
import type { CodeIntelLocation, DefinitionResult, OutlineSymbol } from "@/lib/codeIntel/types";
import type { NavLocation } from "@/lib/codeIntel/navigation";
import { detectAppPlatform } from "@/lib/appPlatform";
import { LSPPlugin } from "@codemirror/lsp-client";
import { useCodeIntelSemanticEnabled } from "@/hooks/useCodeIntelSemanticEnabled";
import { useLspSession } from "@/hooks/useLspSession";
import { isLspDocumentOversized } from "@/lib/codeIntel/lspSession";
import {
  flattenOutline,
  lspDefinition,
  lspHover,
  lspOutline,
  lspReferences,
} from "@/lib/codeIntel/lspRequests";

export type CodeFileEditorProps = {
  value: string;
  fileName?: string;
  language?: string;
  onChange: (text: string) => void;
  onSave?: () => void;
  disabled?: boolean;
  ariaLabel: string;
  /** Enables the shared in-editor find bar; omit to keep CodeMirror's panel. */
  findLabels?: ChatFindBarLabels;
  /** Bumped by the host to open the bar while focus is outside the editor. */
  findRequest?: number;
  codeIntel?: CodeIntelEditorOptions;
};

export type CodeIntelEditorOptions = {
  projectPath: string;
  path: string;
  enabled: boolean;
  /** 允许独立关闭语法索引，同时保留 LSP 语义增强。 */
  indexEnabled?: boolean;
  remote?: boolean;
  truncated?: boolean;
  /**
   * The buffer has unsaved edits. Only then does the host need the draft text:
   * an unmodified file resolves against the index, so sending the document
   * would force a full tree-sitter parse per request.
   */
  dirty?: boolean;
  focusLine?: number | null;
  focusColumn?: number | null;
  onOpenLocation: (loc: CodeIntelLocation) => void;
  onNavigationStart?: (location: NavLocation) => void;
  onDefinitionCandidates?: (result: DefinitionResult, from: NavLocation) => void;
  onReferenceCandidates?: (
    locations: CodeIntelLocation[],
    from: NavLocation,
    truncated: boolean,
  ) => void;
  onOutlineCandidates?: (
    locations: CodeIntelLocation[],
    kinds: string[],
    from: NavLocation,
  ) => void;
  onWorkspaceSymbolsRequest?: (request: CodeIntelRequest) => void;
  onStatus?: (status: "building" | "unsupported" | null) => void;
};

const findQueryFacet = Facet.define<string, string>({
  combine: (values) => values[0] ?? "",
});

const findActiveFacet = Facet.define<number, number>({
  combine: (values) => values[0] ?? -1,
});

/** Rebuilds literal match marks from the current document and query. */
const findDecorationField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(decorations, tr) {
    if (!tr.docChanged && !tr.reconfigured) return decorations;
    const query = tr.state.facet(findQueryFacet);
    if (!query) return Decoration.none;
    const active = tr.state.facet(findActiveFacet);
    const matches = findFileTextMatches(tr.state.doc.toString(), query);
    return Decoration.set(
      matches.map((match, index) =>
        Decoration.mark({
          class:
            index === active
              ? "cm-find-hit cm-find-hit--active"
              : "cm-find-hit",
        }).range(
          match.index,
          Math.min(match.index + query.length, tr.state.doc.length),
        ),
      ),
      true,
    );
  },
  provide: (field) => EditorView.decorations.from(field),
});

export function CodeFileEditor({
  value,
  fileName,
  language,
  onChange,
  onSave,
  disabled = false,
  ariaLabel,
  findLabels,
  findRequest = 0,
  codeIntel,
}: CodeFileEditorProps): ReactNode {
  const hostRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const langComp = useRef(new Compartment());
  const themeComp = useRef(new Compartment());
  const editComp = useRef(new Compartment());
  const findComp = useRef(new Compartment());
  const codeIntelComp = useRef(new Compartment());
  const lspComp = useRef(new Compartment());
  const codeIntelRef = useRef(codeIntel);
  const lspLeaseRef = useRef<ReturnType<typeof useLspSession>>(null);
  const onChangeRef = useRef(onChange);
  const onSaveRef = useRef(onSave);
  const semanticEnabled = useCodeIntelSemanticEnabled();
  const lspLease = useLspSession({
    projectPath: codeIntel?.projectPath ?? "",
    path: codeIntel?.path ?? "",
    enabled: !!codeIntel?.enabled && semanticEnabled && !codeIntel?.remote,
    remote: codeIntel?.remote,
    truncated: codeIntel?.truncated,
    oversized: isLspDocumentOversized(value),
  });
  const hasLspLease = !!lspLease;
  onChangeRef.current = onChange;
  onSaveRef.current = onSave;
  codeIntelRef.current = codeIntel;
  lspLeaseRef.current = lspLease;

  const lspContext = useCallback(() => {
    const lease = lspLeaseRef.current;
    const config = codeIntelRef.current;
    const view = viewRef.current;
    if (!lease || !config || config.remote || !view || !LSPPlugin.get(view)) {
      return null;
    }
    return {
      client: lease.client,
      onFailure: lease.onFailure,
      projectPath: config.projectPath,
      uri: lease.uri,
    };
  }, []);

  const codeIntelStatus = useCallback((error?: unknown) => {
    const config = codeIntelRef.current;
    if (!config) return;
    if (error == null) {
      config.onStatus?.(null);
      return;
    }
    const message = String(error ?? "").toLowerCase();
    if (/unsupported|unknown language|language not/.test(message)) {
      config.onStatus?.("unsupported");
    } else if (/build|indexing|busy/.test(message)) {
      config.onStatus?.("building");
    } else if (error != null) {
      console.error("[code-intel] editor request failed", error);
    }
  }, []);

  const codeIntelDraftText = useCallback((): string | undefined => {
    const config = codeIntelRef.current;
    if (!config?.dirty) return undefined;
    return viewRef.current?.state.doc.toString();
  }, []);

  const codeIntelFrom = useCallback((request: CodeIntelRequest): NavLocation => {
    const config = codeIntelRef.current;
    return { path: config?.path ?? "", line: request.line, column: request.column };
  }, []);

  const openCodeIntelLocation = useCallback(
    (location: CodeIntelLocation, request: CodeIntelRequest) => {
      const config = codeIntelRef.current;
      if (!config) return;
      config.onNavigationStart?.(codeIntelFrom(request));
      config.onOpenLocation(location);
    },
    [codeIntelFrom],
  );

  const requestCodeIntelDefinition = useCallback(
    async (request: CodeIntelRequest) => {
      const config = codeIntelRef.current;
      if (!config || config.remote) return;
      if (!config.enabled) {
        config.onStatus?.("unsupported");
        return;
      }
      const lsp = lspContext();
      if (lsp) {
        try {
          const result = await lspDefinition(lsp, request.line, request.column);
          codeIntelStatus();
          if (result?.locations.length) {
            if (result.locations.length === 1) {
              openCodeIntelLocation(result.locations[0], request);
            } else {
              const from = codeIntelFrom(request);
              if (config.onDefinitionCandidates) config.onDefinitionCandidates(result, from);
              else openCodeIntelLocation(result.locations[0], request);
            }
            return;
          }
        } catch (error) {
          codeIntelStatus(error);
        }
      }
      if (config.indexEnabled === false) return;
      try {
        const result = await codeIntelDefinition({
          projectPath: config.projectPath,
          path: config.path,
          line: request.line,
          column: request.column,
          text: codeIntelDraftText(),
        });
        codeIntelStatus();
        if (result.locations.length === 1) {
          openCodeIntelLocation(result.locations[0], request);
        } else if (result.locations.length > 1) {
          const from = codeIntelFrom(request);
          if (config.onDefinitionCandidates) config.onDefinitionCandidates(result, from);
          else openCodeIntelLocation(result.locations[0], request);
        }
      } catch (error) {
        codeIntelStatus(error);
      }
    },
    [codeIntelFrom, codeIntelStatus, lspContext, openCodeIntelLocation],
  );

  const requestCodeIntelReferences = useCallback(
    async (request: CodeIntelRequest) => {
      const config = codeIntelRef.current;
      if (!config || config.remote) return;
      if (!config.enabled) {
        config.onStatus?.("unsupported");
        return;
      }
      let semanticLocations: CodeIntelLocation[] = [];
      let truncated = false;
      const lsp = lspContext();
      if (lsp) {
        try {
          semanticLocations = await lspReferences(lsp, request.line, request.column);
          codeIntelStatus();
        } catch (error) {
          codeIntelStatus(error);
        }
      }
      let indexLocations: CodeIntelLocation[] = [];
      if (config.indexEnabled !== false) {
        try {
          const result = await codeIntelReferences({
            projectPath: config.projectPath,
            path: config.path,
            line: request.line,
            column: request.column,
          });
          truncated = result.truncated;
          indexLocations = result.locations.map((location) => ({ ...location, source: "index" }));
          codeIntelStatus();
        } catch (error) {
          if (!semanticLocations.length) codeIntelStatus(error);
        }
      }
      const mergedLocations = new Map<string, CodeIntelLocation>();
      semanticLocations.forEach((location) => {
        mergedLocations.set(`${location.path}:${location.line}:${location.column}`, location);
      });
      indexLocations.forEach((location) => {
        const key = `${location.path}:${location.line}:${location.column}`;
        if (!mergedLocations.has(key)) mergedLocations.set(key, location);
      });
      const locations = Array.from(mergedLocations.values());
      if (locations.length === 1 && !truncated) {
        openCodeIntelLocation(locations[0], request);
      } else if (locations.length > 0) {
        const from = codeIntelFrom(request);
        if (config.onReferenceCandidates) {
          config.onReferenceCandidates(locations, from, truncated);
        } else {
          openCodeIntelLocation(locations[0], request);
        }
      }
    },
    [codeIntelFrom, codeIntelStatus, lspContext, openCodeIntelLocation],
  );

  const requestCodeIntelOutline = useCallback(
    async (request: CodeIntelRequest) => {
      const config = codeIntelRef.current;
      if (!config || config.remote) return;
      if (!config.enabled) {
        config.onStatus?.("unsupported");
        return;
      }
      const lsp = lspContext();
      let symbols: OutlineSymbol[] = [];
      let path = config.path;
      let source: "lsp" | "index" = "lsp";
      if (lsp) {
        try {
          symbols = flattenOutline(await lspOutline(lsp));
          codeIntelStatus();
        } catch (error) {
          codeIntelStatus(error);
        }
      }
      if (!symbols.length && config.indexEnabled !== false) {
        source = "index";
        try {
          const result = await codeIntelOutline(config.projectPath, config.path);
          codeIntelStatus();
          path = result.path;
          symbols = flattenOutline(result.symbols);
        } catch (error) {
          codeIntelStatus(error);
          return;
        }
      }
      const locations = symbols.map((symbol) => ({
        path,
        line: symbol.line,
        column: symbol.column,
        source,
      }));
      if (locations.length === 1) openCodeIntelLocation(locations[0], request);
      else if (locations.length > 1) {
        const from = codeIntelFrom(request);
        if (config.onOutlineCandidates) {
          config.onOutlineCandidates(locations, symbols.map((symbol) => symbol.kind), from);
        } else openCodeIntelLocation(locations[0], request);
      }
    },
    [codeIntelFrom, codeIntelStatus, lspContext, openCodeIntelLocation],
  );

  const requestWorkspaceSymbols = useCallback((request: CodeIntelRequest) => {
    const config = codeIntelRef.current;
    if (
      !config ||
      config.remote ||
      !config.enabled ||
      config.indexEnabled === false
    ) {
      return;
    }
    config.onWorkspaceSymbolsRequest?.(request);
  }, []);

  const hoverCodeIntel = useCallback(
    async (request: CodeIntelRequest): Promise<CodeIntelHover | null> => {
      const config = codeIntelRef.current;
      if (!config?.enabled || config.remote) return null;
      const lsp = lspContext();
      if (lsp) {
        try {
          const content = await lspHover(lsp, request.line, request.column);
          codeIntelStatus();
          if (content) return { content };
        } catch (error) {
          codeIntelStatus(error);
        }
      }
      if (config.indexEnabled === false) return null;
      try {
        const result = await codeIntelDefinition({
          projectPath: config.projectPath,
          path: config.path,
          line: request.line,
          column: request.column,
          text: codeIntelDraftText(),
        });
        codeIntelStatus();
        return result;
      } catch (error) {
        codeIntelStatus(error);
        return null;
      }
    },
    [codeIntelStatus, lspContext],
  );

  const codeIntelExtension = useCallback(() => {
    const config = codeIntelRef.current;
    return createCodeIntelExtension({
      enabled:
        !!config?.enabled &&
        !config.remote &&
        (config.indexEnabled !== false || (semanticEnabled && hasLspLease)),
      language: codeEditorLangId(fileName, language),
      onRequestDefinition: requestCodeIntelDefinition,
      onRequestReferences: requestCodeIntelReferences,
      onRequestOutline: requestCodeIntelOutline,
      onRequestWorkspaceSymbols: requestWorkspaceSymbols,
      onHover: hoverCodeIntel,
      onUnsupported: () => {
        const current = codeIntelRef.current;
        if (
          !current ||
          current.remote ||
          (current.indexEnabled === false && !(semanticEnabled && hasLspLease))
        ) {
          return;
        }
        current.onStatus?.("unsupported");
      },
      platform: detectAppPlatform() === "mac" ? "mac" : "other",
    });
  }, [
    fileName,
    hoverCodeIntel,
    language,
    hasLspLease,
    requestCodeIntelDefinition,
    requestCodeIntelOutline,
    requestCodeIntelReferences,
    requestWorkspaceSymbols,
    semanticEnabled,
  ]);

  const findMatchesFor = useCallback(
    (query: string) => findFileTextMatches(value, query),
    [value],
  );
  const {
    open: findOpen,
    query: findQuery,
    matches: findMatches,
    active: findActive,
    nonce: findNonce,
    setQuery: setFindQuery,
    openFind,
    close: closeFindSession,
    step: stepFind,
  } = useFindSession(findMatchesFor);
  const findOpenRef = useRef(false);
  findOpenRef.current = findOpen;
  const closeFind = useCallback(() => {
    closeFindSession();
    viewRef.current?.focus();
  }, [closeFindSession]);
  const seedFind = useCallback(() => {
    const view = viewRef.current;
    if (!view) return "";
    const { from, to } = view.state.selection.main;
    return from === to ? "" : findSeedFromSelection(view.state.sliceDoc(from, to));
  }, []);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const saveCmd = () => {
      onSaveRef.current?.();
      return true;
    };

    const state = EditorState.create({
      doc: value,
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightActiveLine(),
        drawSelection(),
        bracketMatching(),
        highlightSelectionMatches(),
        history(),
        indentUnit.of("  "),
        EditorState.tabSize.of(2),
        keymap.of([
          { key: "Mod-s", run: saveCmd, preventDefault: true },
          ...searchKeymap,
          ...historyKeymap,
          indentWithTab,
          ...defaultKeymap,
        ]),
        langComp.current.of(codeEditorLanguageExtension(fileName, language)),
        themeComp.current.of(codeEditorThemeExtensions(readCodeEditorTheme())),
        editComp.current.of([
          EditorState.readOnly.of(disabled),
          EditorView.editable.of(!disabled),
        ]),
        findComp.current.of([
          findQueryFacet.of(""),
          findActiveFacet.of(-1),
          findDecorationField,
        ]),
        codeIntelComp.current.of(codeIntel ? codeIntelExtension() : []),
        lspComp.current.of([]),
        // Theme extensions already provide Atom One dark/light highlighting.
        // Do not mount defaultHighlightStyle (light-theme ink).
        EditorView.updateListener.of((update) => {
          if (!update.docChanged) return;
          onChangeRef.current(update.state.doc.toString());
        }),
        EditorView.contentAttributes.of({
          "aria-label": ariaLabel,
        }),
      ],
    });

    const view = new EditorView({ state, parent: host });
    viewRef.current = view;

    // Packaged WebViews can mount before the flex host has a real box;
    // re-measure so .cm-content gets a non-zero width.
    const measure = () => view.requestMeasure();
    const timers: number[] = [];
    const raf = window.requestAnimationFrame(() => {
      measure();
      timers.push(window.setTimeout(measure, 50));
      timers.push(window.setTimeout(measure, 250));
    });

    return () => {
      window.cancelAnimationFrame(raf);
      timers.forEach((id) => window.clearTimeout(id));
      view.destroy();
      viewRef.current = null;
    };
    // Mount once per editor instance (parent should key by file tab).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: codeIntelComp.current.reconfigure(
        codeIntel ? codeIntelExtension() : [],
      ),
    });
  }, [
    codeIntel != null,
    codeIntel?.enabled,
    codeIntel?.indexEnabled,
    codeIntel?.path,
    codeIntel?.projectPath,
    codeIntel?.remote,
    codeIntelExtension,
  ]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch(setDiagnostics(view.state, []));
    view.dispatch({
      effects: lspComp.current.reconfigure(
        lspLease
          ? [
              linter(null),
              lintGutter(),
              LSPPlugin.create(lspLease.client, lspLease.uri, lspLease.languageId),
            ]
          : [],
      ),
    });
  }, [lspLease]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    if (current === value) return;
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: value },
    });
    view.requestMeasure();
  }, [value]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: langComp.current.reconfigure(
        codeEditorLanguageExtension(fileName, language),
      ),
    });
  }, [fileName, language]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: editComp.current.reconfigure([
        EditorState.readOnly.of(disabled),
        EditorView.editable.of(!disabled),
      ]),
    });
  }, [disabled]);

  useEffect(() => {
    const view = viewRef.current;
    const lineNumber = codeIntel?.focusLine;
    if (!view || !Number.isInteger(lineNumber) || lineNumber! < 1 || lineNumber! > view.state.doc.lines) {
      return;
    }
    const line = view.state.doc.line(lineNumber!);
    const column = codeIntel?.focusColumn;
    const offset =
      line.from +
      (Number.isInteger(column) && column! > 0
        ? Math.min(column! - 1, line.length)
        : 0);
    view.dispatch({
      selection: { anchor: offset },
      effects: EditorView.scrollIntoView(offset, { y: "center" }),
    });
  }, [codeIntel?.focusColumn, codeIntel?.focusLine]);

  useEffect(() => {
    const apply = () => {
      const view = viewRef.current;
      if (!view) return;
      view.dispatch({
        effects: themeComp.current.reconfigure(
          codeEditorThemeExtensions(readCodeEditorTheme()),
        ),
      });
      view.requestMeasure();
    };
    apply();
    const el = document.documentElement;
    const mo = new MutationObserver(apply);
    mo.observe(el, { attributes: true, attributeFilter: ["data-theme"] });
    return () => mo.disconnect();
  }, []);

  // Match marks follow query + active index; the state field rebuilds them
  // automatically when the document changes underneath.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const query = findOpen ? findQuery : "";
    view.dispatch({
      effects: findComp.current.reconfigure([
        findQueryFacet.of(query),
        findActiveFacet.of(findOpen ? findActive : -1),
        findDecorationField,
      ]),
    });
    const match = findOpen ? findMatches[findActive] : undefined;
    if (!match) return;
    const length = Math.min(
      findQuery.length,
      view.state.doc.length - match.index,
    );
    view.dispatch({
      selection: { anchor: match.index, head: match.index + length },
      effects: EditorView.scrollIntoView(match.index, { y: "center" }),
    });
  }, [findActive, findMatches, findOpen, findQuery]);

  useEffect(() => {
    if (findRequest > 0 && findLabels) openFind(seedFind());
  }, [findRequest, findLabels, openFind, seedFind]);

  useEffect(() => {
    if (!findLabels) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      const root = rootRef.current;
      const target = e.target as Node | null;
      if (!root || !target || !root.contains(target)) return;
      if (e.key === "Escape" && findOpenRef.current) {
        e.preventDefault();
        e.stopPropagation();
        closeFind();
        return;
      }
      const matched = matchGlobalShortcut({
        key: e.key.toLowerCase(),
        mod: e.metaKey || e.ctrlKey,
        shift: e.shiftKey,
        alt: e.altKey,
        typing: false,
      });
      if (matched !== "findInChat") return;
      e.preventDefault();
      e.stopPropagation();
      openFind(seedFind());
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [closeFind, findLabels, openFind, seedFind]);

  return (
    <div
      ref={rootRef}
      className="rp-code-editor"
      data-testid="code-file-editor"
      style={{ position: "relative", height: "100%", minHeight: 0 }}
    >
      {findOpen && findLabels ? (
        <div className="rp-find-overlay">
          <ChatFindBar
            query={findQuery}
            activeIndex={findActive}
            matchCount={findMatches.length}
            focusNonce={findNonce}
            testId="code-find-bar"
            labels={findLabels}
            onQueryChange={setFindQuery}
            onPrev={() => stepFind(-1)}
            onNext={() => stepFind(1)}
            onClose={closeFind}
          />
        </div>
      ) : null}
      <div ref={hostRef} style={{ height: "100%", minHeight: 0 }} />
    </div>
  );
}
