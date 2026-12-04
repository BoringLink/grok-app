/** CodeMirror interaction layer for code-intelligence navigation. */

import {
  StateEffect,
  type EditorState,
  type Extension,
  type Range,
} from "@codemirror/state";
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
import { isModifierClick, toOneBasedLocation, type PlatformKind } from "./modifierClick";

export type CodeIntelRequest = {
  line: number;
  column: number;
  text: string;
};

export type CodeIntelHover = DefinitionResult | { content: string };

export type CodeIntelExtensionOptions = {
  enabled: boolean;
  onRequestDefinition?: (request: CodeIntelRequest) => void;
  onRequestReferences?: (request: CodeIntelRequest) => void;
  onRequestOutline?: (request: CodeIntelRequest) => void;
  onHover?: (request: CodeIntelRequest) => Promise<CodeIntelHover | null> | CodeIntelHover | null;
  onUnsupported?: () => void;
  platform?: PlatformKind;
};

const refreshModifierMarks = StateEffect.define<boolean>();
const identifier = /[$_\p{L}][$_\p{L}\p{N}]*/gu;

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

function createLinkDecorations(view: EditorView): DecorationSet {
  const ranges = view.visibleRanges.flatMap(({ from, to }) => {
    const marks: Range<Decoration>[] = [];
    let line = view.state.doc.lineAt(from);
    while (line.from < to) {
      for (const match of line.text.matchAll(identifier)) {
        const start = line.from + (match.index ?? 0);
        const end = start + match[0].length;
        marks.push(Decoration.mark({ class: "cm-code-intel-link" }).range(start, end));
      }
      if (line.number >= view.state.doc.lines) break;
      line = view.state.doc.line(line.number + 1);
    }
    return marks;
  });
  return Decoration.set(ranges, true);
}

class ModifierLinkPlugin {
  decorations: DecorationSet = Decoration.none;
  private modifierHeld = false;
  private queuedModifier = false;
  private frame: number | null = null;
  private destroyed = false;

  constructor(private readonly view: EditorView, private readonly options: CodeIntelExtensionOptions) {
    window.addEventListener("keydown", this.onKeyDown, true);
    window.addEventListener("keyup", this.onKeyUp, true);
    window.addEventListener("blur", this.onWindowBlur);
    view.dom.addEventListener("blur", this.onEditorBlur, true);
    view.dom.addEventListener("mousedown", this.onMouseDown, true);
  }

  update(update: ViewUpdate) {
    let modifierChanged = false;
    for (const transaction of update.transactions) {
      for (const effect of transaction.effects) {
        if (!effect.is(refreshModifierMarks)) continue;
        this.modifierHeld = effect.value;
        modifierChanged = true;
      }
    }
    if (modifierChanged || update.docChanged || update.viewportChanged) {
      this.decorations =
        this.options.enabled && this.modifierHeld
          ? createLinkDecorations(this.view)
          : Decoration.none;
    }
  }

  destroy() {
    this.destroyed = true;
    if (this.frame != null) window.cancelAnimationFrame(this.frame);
    window.removeEventListener("keydown", this.onKeyDown, true);
    window.removeEventListener("keyup", this.onKeyUp, true);
    window.removeEventListener("blur", this.onWindowBlur);
    this.view.dom.removeEventListener("blur", this.onEditorBlur, true);
    this.view.dom.removeEventListener("mousedown", this.onMouseDown, true);
  }

  private modifierName(): string {
    return (this.options.platform ?? (isMacPlatform() ? "mac" : "other")) === "mac"
      ? "Meta"
      : "Control";
  }

  private setModifierHeld(held: boolean) {
    if (this.queuedModifier === held && this.modifierHeld === held) return;
    this.queuedModifier = held;
    if (this.frame != null) return;
    this.frame = window.requestAnimationFrame(() => {
      this.frame = null;
      if (this.destroyed) return;
      this.view.dispatch({ effects: refreshModifierMarks.of(this.queuedModifier) });
    });
  }

  private onKeyDown = (event: KeyboardEvent) => {
    if (event.key === this.modifierName()) this.setModifierHeld(true);
  };

  private onKeyUp = (event: KeyboardEvent) => {
    if (event.key === this.modifierName()) this.setModifierHeld(false);
  };

  private onWindowBlur = () => this.setModifierHeld(false);
  private onEditorBlur = () => this.setModifierHeld(false);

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
  if (options.onRequestOutline) {
    bindings.push({
      key: "Mod-Shift-O",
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
          const request = codeIntelRequestAt(view.state, pos);
          if (!request.text) return null;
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
