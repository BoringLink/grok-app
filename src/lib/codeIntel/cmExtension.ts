/** CodeMirror interaction layer for code-intelligence navigation. */

import {
  StateEffect,
  type EditorState,
  type Extension,
} from "@codemirror/state";
import { syntaxTree } from "@codemirror/language";
import {
  Decoration,
  EditorView,
  ViewPlugin,
  hoverTooltip,
  keymap,
  type DecorationSet,
  type KeyBinding,
  type ViewUpdate,
} from "@codemirror/view";
import type { DefinitionResult } from "./types";
import { isBuiltinTypeName } from "./builtinTypes";
import {
  isModifierClick,
  toOneBasedLocation,
  type PlatformKind,
} from "./modifierClick";

export type CodeIntelRequest = {
  line: number;
  column: number;
  text: string;
};

export type CodeIntelHover = DefinitionResult | { content: string };

export type CodeIntelExtensionOptions = {
  enabled: boolean;
  /** Highlight.js language id of the document, used to skip predeclared types. */
  language?: string | null;
  onRequestDefinition?: (request: CodeIntelRequest) => void;
  onRequestReferences?: (request: CodeIntelRequest) => void;
  onRequestOutline?: (request: CodeIntelRequest) => void;
  onRequestWorkspaceSymbols?: (request: CodeIntelRequest) => void;
  onHover?: (request: CodeIntelRequest) => Promise<CodeIntelHover | null> | CodeIntelHover | null;
  onUnsupported?: () => void;
  platform?: PlatformKind;
};

type LinkMark = { from: number; to: number } | null;
/** Word under the pointer, resolved on pointer movement (never on keydown). */
type PointerWord = { from: number; to: number; text: string } | null;

// The mark is resolved before dispatch: reading layout inside `update` is
// forbidden by CodeMirror ("Reading the editor layout isn't allowed during an
// update"), so the pointer target travels with the effect.
const refreshModifierMarks = StateEffect.define<{ held: boolean; mark: LinkMark }>();

const identifier = /^[$_\p{L}][$_\p{L}\p{N}]*$/u;
// Token families that must never advertise definition jumps: a keyword or a
// literal is not a symbol, and a fragment inside a string/comment has no
// definition to open.
const nonLinkableNode = /Comment|String|RegExp|Number|Boolean|Literal|Meta|Escape|Character|DocString/;
// Legacy stream parsers name tree nodes after the token style instead of the
// source text. `keyword` also covers predeclared Go types, `atom` the Rust
// scalar types, and `variableName.standard` Dart's built-in types.
const nonLinkableTokenStyle = new Set([
  "keyword",
  "atom",
  "meta",
  "string",
  "comment",
  "number",
  "bool",
  "regexp",
  "variableName.standard",
]);

export function codeIntelRequestAt(state: EditorState, pos: number): CodeIntelRequest {
  const offset = Math.max(0, Math.min(pos, state.doc.length));
  const line = state.doc.lineAt(offset);
  const position = toOneBasedLocation(line.number, offset - line.from + 1);
  const word = state.wordAt(offset);
  return {
    line: position?.line ?? line.number,
    column: position?.column ?? 1,
    text: word ? state.doc.sliceString(word.from, word.to) : "",
  };
}

function isMacPlatform(): boolean {
  return typeof navigator !== "undefined" && /mac|iphone|ipad/i.test(navigator.userAgent);
}

/**
 * Identifier under `pos` when it is a symbol worth jumping to. The syntax tree
 * filters keywords, literals, and text inside strings/comments; `languageId`
 * filters predeclared type names such as `string` or `int`. A language without
 * a parser (plain text) keeps every identifier linkable.
 */
export function linkableWordAt(
  state: EditorState,
  pos: number,
  languageId?: string | null,
): { from: number; to: number } | null {
  const offset = Math.max(0, Math.min(pos, state.doc.length));
  const word = state.wordAt(offset);
  if (!word) return null;
  return isLinkableRange(
    state,
    word.from,
    state.doc.sliceString(word.from, word.to),
    languageId,
  )
    ? { from: word.from, to: word.to }
    : null;
}

/** Classification shared by the modifier pill and the hover tooltip. */
export function isLinkableRange(
  state: EditorState,
  from: number,
  text: string,
  languageId?: string | null,
): boolean {
  if (!identifier.test(text)) return false;
  if (isBuiltinTypeName(languageId, text)) return false;
  const node = syntaxTree(state).resolveInner(from, 1);
  if (nonLinkableNode.test(node.name)) return false;
  if (nonLinkableTokenStyle.has(node.name)) return false;
  // Keywords such as `const` or `return` are their own tree node named after
  // the literal token; they are not identifiers even though they are words.
  if (node.name === text) return false;
  return true;
}

/**
 * Hover/definition request for `pos`, or null when the token is not a symbol.
 * Returning null keeps keywords, strings, and builtins from paying for a full
 * host-side parse just to show "no definition".
 */
export function codeIntelHoverRequest(
  state: EditorState,
  pos: number,
  languageId?: string | null,
): CodeIntelRequest | null {
  if (!linkableWordAt(state, pos, languageId)) return null;
  return codeIntelRequestAt(state, pos);
}

function createLinkDecoration(mark: LinkMark): DecorationSet {
  if (!mark) return Decoration.none;
  return Decoration.set(
    [Decoration.mark({ class: "cm-code-intel-link" }).range(mark.from, mark.to)],
    true,
  );
}

const MAX_CLASSIFICATION_CACHE = 512;

function sameMark(a: LinkMark, b: LinkMark): boolean {
  return a == null || b == null ? a === b : a.from === b.from && a.to === b.to;
}

class ModifierLinkPlugin {
  decorations: DecorationSet = Decoration.none;
  private modifierHeld = false;
  private pointer: { x: number; y: number } | null = null;
  private pointerWord: PointerWord = null;
  private pointerMark: LinkMark = null;
  private pointerDirty = false;
  private shown: LinkMark = null;
  /** `${docVersion}:${from}:${to}` → linkable. A word keeps its verdict while
   *  the pointer sweeps back and forth over it. */
  private linkable = new Map<string, boolean>();
  private docVersion = 0;
  private listening = false;
  private frame: number | null = null;
  private destroyed = false;

  constructor(private readonly view: EditorView, private readonly options: CodeIntelExtensionOptions) {
    // Window-level modifier keys are attached only while the pointer is over
    // this editor, so idle editors do no work when Cmd is pressed elsewhere.
    view.dom.addEventListener("mouseenter", this.onMouseEnter, true);
    view.dom.addEventListener("mousemove", this.onMouseMove, true);
    view.dom.addEventListener("mouseleave", this.onMouseLeave, true);
    view.dom.addEventListener("mousedown", this.onMouseDown, true);
    view.scrollDOM.addEventListener("scroll", this.onScroll, { passive: true });
  }

  update(update: ViewUpdate) {
    for (const transaction of update.transactions) {
      for (const effect of transaction.effects) {
        if (!effect.is(refreshModifierMarks)) continue;
        this.modifierHeld = effect.value.held;
        this.shown = effect.value.mark;
        this.decorations = this.options.enabled
          ? createLinkDecoration(effect.value.mark)
          : Decoration.none;
      }
    }
    if (update.docChanged) {
      this.docVersion += 1;
      this.linkable.clear();
      this.pointerDirty = true;
      this.pointerMark = null;
      if (this.shown) {
        this.shown = null;
        this.decorations = Decoration.none;
      }
      if (this.pointer) this.scheduleRefresh();
    }
  }

  destroy() {
    this.destroyed = true;
    if (this.frame != null) window.cancelAnimationFrame(this.frame);
    this.view.dom.removeEventListener("mouseenter", this.onMouseEnter, true);
    this.view.dom.removeEventListener("mousemove", this.onMouseMove, true);
    this.view.dom.removeEventListener("mouseleave", this.onMouseLeave, true);
    this.view.dom.removeEventListener("mousedown", this.onMouseDown, true);
    this.view.scrollDOM.removeEventListener("scroll", this.onScroll);
    this.detachModifierListeners();
  }

  private modifierName(): string {
    return (this.options.platform ?? (isMacPlatform() ? "mac" : "other")) === "mac"
      ? "Meta"
      : "Control";
  }

  private isHeld(event: { metaKey: boolean; ctrlKey: boolean }): boolean {
    return this.modifierName() === "Meta" ? event.metaKey : event.ctrlKey;
  }

  /** Word under the pointer. This is the only layout read, and it happens on
   *  pointer frames, never in the modifier keydown path. */
  private resolvePointerWord(): PointerWord {
    const pointer = this.pointer;
    if (!pointer) return null;
    const content = this.view.contentDOM.getBoundingClientRect();
    if (
      pointer.x < content.left ||
      pointer.x > content.right ||
      pointer.y < content.top ||
      pointer.y > content.bottom
    ) {
      return null;
    }
    const pos = this.view.posAtCoords({ x: pointer.x, y: pointer.y });
    if (pos == null) return null;
    const word = this.view.state.wordAt(pos);
    if (!word) return null;
    return {
      from: word.from,
      to: word.to,
      text: this.view.state.doc.sliceString(word.from, word.to),
    };
  }

  private syncPointerWord() {
    if (!this.pointerDirty) return;
    this.pointerDirty = false;
    this.pointerWord = this.resolvePointerWord();
    const word = this.pointerWord;
    if (!word) {
      this.pointerMark = null;
      return;
    }
    const key = `${this.docVersion}:${word.from}:${word.to}`;
    let linkable = this.linkable.get(key);
    if (linkable === undefined) {
      linkable = isLinkableRange(
        this.view.state,
        word.from,
        word.text,
        this.options.language,
      );
      if (this.linkable.size >= MAX_CLASSIFICATION_CACHE) this.linkable.clear();
      this.linkable.set(key, linkable);
    }
    this.pointerMark = linkable ? { from: word.from, to: word.to } : null;
  }

  private currentMark(): LinkMark {
    return this.pointerMark;
  }

  private scheduleRefresh() {
    if (this.frame != null) return;
    this.frame = window.requestAnimationFrame(() => {
      this.frame = null;
      if (this.destroyed) return;
      this.syncPointerWord();
      this.applyMark(this.modifierHeld ? this.currentMark() : null);
    });
  }

  private applyMark(mark: LinkMark) {
    if (sameMark(this.shown, mark)) return;
    this.shown = mark;
    this.view.dispatch({
      effects: refreshModifierMarks.of({ held: this.modifierHeld, mark }),
    });
  }

  private attachModifierListeners() {
    if (this.listening) return;
    this.listening = true;
    window.addEventListener("keydown", this.onKeyDown, true);
    window.addEventListener("keyup", this.onKeyUp, true);
    window.addEventListener("blur", this.onWindowBlur);
  }

  private detachModifierListeners() {
    if (!this.listening) return;
    this.listening = false;
    window.removeEventListener("keydown", this.onKeyDown, true);
    window.removeEventListener("keyup", this.onKeyUp, true);
    window.removeEventListener("blur", this.onWindowBlur);
  }

  private setModifierHeld(held: boolean) {
    if (this.modifierHeld === held) return;
    this.modifierHeld = held;
    this.scheduleRefresh();
  }

  private onKeyDown = (event: KeyboardEvent) => {
    if (event.key === this.modifierName()) this.setModifierHeld(true);
  };

  private onKeyUp = (event: KeyboardEvent) => {
    if (event.key === this.modifierName()) this.setModifierHeld(false);
  };

  private onWindowBlur = () => this.setModifierHeld(false);

  private onMouseEnter = () => {
    this.attachModifierListeners();
    this.pointerDirty = true;
  };

  private onMouseMove = (event: MouseEvent) => {
    this.pointer = { x: event.clientX, y: event.clientY };
    this.pointerDirty = true;
    // Pointer events carry the live modifier state, so holding Cmd before
    // moving into the editor reveals the pill without a keypress.
    if (this.isHeld(event) && !this.modifierHeld) this.modifierHeld = true;
    this.scheduleRefresh();
  };

  private onMouseLeave = () => {
    this.detachModifierListeners();
    if (!this.pointer && !this.modifierHeld && !this.shown) return;
    this.pointer = null;
    this.pointerWord = null;
    this.pointerMark = null;
    this.pointerDirty = false;
    this.modifierHeld = false;
    this.scheduleRefresh();
  };

  private onScroll = () => {
    if (!this.pointer) return;
    this.pointerDirty = true;
    this.scheduleRefresh();
  };

  private onMouseDown = (event: MouseEvent) => {
    if (event.button !== 0) return;
    if (!isModifierClick(event, (this.options.platform ?? (isMacPlatform() ? "mac" : "other")))) return;
    event.preventDefault();
    event.stopPropagation();
    if (!this.options.enabled) {
      this.options.onUnsupported?.();
      return;
    }
    const pos = this.view.posAtCoords({ x: event.clientX, y: event.clientY });
    if (pos == null) return;
    this.options.onRequestDefinition?.(codeIntelRequestAt(this.view.state, pos));
  };
}

function requestAtSelection(view: EditorView): CodeIntelRequest {
  return codeIntelRequestAt(view.state, view.state.selection.main.head);
}

export function createCodeIntelExtension(
  options: CodeIntelExtensionOptions,
): Extension {
  const bindings: KeyBinding[] = [];
  if (options.onRequestDefinition) {
    bindings.push({
      key: "F12",
      run: (view: EditorView) => {
        if (!options.enabled) options.onUnsupported?.();
        else options.onRequestDefinition?.(requestAtSelection(view));
        return true;
      },
      preventDefault: true,
    });
  }
  if (options.onRequestReferences) {
    bindings.push({
      key: "Shift-F12",
      run: (view: EditorView) => {
        if (!options.enabled) options.onUnsupported?.();
        else options.onRequestReferences?.(requestAtSelection(view));
        return true;
      },
      preventDefault: true,
    });
  }
  if (options.onRequestWorkspaceSymbols) {
    bindings.push({
      key: "Mod-Shift-O",
      run: (view: EditorView) => {
        if (!options.enabled) options.onUnsupported?.();
        else options.onRequestWorkspaceSymbols?.(requestAtSelection(view));
        return true;
      },
      preventDefault: true,
    });
  }
  if (options.onRequestOutline) {
    bindings.push({
      key: "Mod-Shift-P",
      run: (view: EditorView) => {
        if (!options.enabled) options.onUnsupported?.();
        else options.onRequestOutline?.(requestAtSelection(view));
        return true;
      },
      preventDefault: true,
    });
  }

  // `fromClass` infers the plugin's options argument type from the class
  // constructor, so the extension must be materialized with `.of(options)`.
  const modifierPlugin = ViewPlugin.fromClass(ModifierLinkPlugin, {
    decorations: (plugin) => plugin.decorations,
  });
  const extensions: Extension[] = [modifierPlugin.of(options)];
  if (bindings.length) extensions.push(keymap.of(bindings));
  if (options.enabled && options.onHover) {
    extensions.push(
      hoverTooltip(
        async (view, pos) => {
          const request = codeIntelHoverRequest(view.state, pos, options.language);
          if (!request) return null;
          const result = await options.onHover?.(request);
          if (!result) return null;
          const location = "locations" in result ? result.locations[0] : null;
          const content = "content" in result ? result.content : null;
          if (!location && !content) return null;
          const word = view.state.wordAt(pos);
          return {
            pos: word?.from ?? pos,
            end: word?.to ?? pos,
            above: true,
            create: () => {
              const dom = document.createElement("div");
              dom.className = "cm-tooltip cm-code-intel-tooltip";
              dom.setAttribute("role", "status");
              dom.textContent = content ?? `${location!.path}:${location!.line}`;
              return { dom };
            },
          };
        },
        { hoverTime: 300 },
      ),
    );
  }
  return extensions;
}
