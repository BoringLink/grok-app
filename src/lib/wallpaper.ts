/**
 * Optional custom wallpaper: user image / video / animated gif → persisted as a
 * Blob in IndexedDB (large payloads, durable across restarts) with a tiny meta
 * mirror in localStorage for synchronous boot (so the shell can flip to
 * transparent + scrim before React mounts). Rendered by a React media layer
 * (`<video>` / `<img>`) with absolute layout from {@link WallpaperFocus}
 * (pan + zoom). Source assets are never mutated / re-encoded.
 *
 * Also owns the scrim / blur / surface-opacity prefs layered over it.
 */

import {
  DEFAULT_WALLPAPER_FOCUS,
  normalizeWallpaperFocus,
  parseWallpaperFocus,
  type WallpaperFocus,
} from "./wallpaperFocus";
import {
  normalizeWallpaperClip,
  parseWallpaperClip,
  type WallpaperClip,
} from "./wallpaperClip";

export type { WallpaperFocus } from "./wallpaperFocus";
export type { WallpaperClip } from "./wallpaperClip";
export {
  DEFAULT_WALLPAPER_FOCUS,
  WALLPAPER_FOCUS_MAX_ZOOM,
  isDefaultWallpaperFocus,
  normalizeWallpaperFocus,
  parseWallpaperFocus,
  wallpaperMediaLayout,
} from "./wallpaperFocus";
export {
  WALLPAPER_CLIP_MIN_DURATION,
  clipsEqual,
  enforceVideoClip,
  formatClipTime,
  normalizeWallpaperClip,
  parseWallpaperClip,
} from "./wallpaperClip";

export const WALLPAPER_STORAGE_KEY = "grok-app.wallpaper";
/** Scrim opacity over wallpaper only (0 = clear veil, 100 = full dim). */
export const WALLPAPER_SCRIM_STORAGE_KEY = "grok-app.wallpaper-scrim";
/** Wallpaper media / overlay blur (0 = sharp, 100 = full built-in blur). */
export const WALLPAPER_BLUR_STORAGE_KEY = "grok-app.wallpaper-blur";
/** Chat composer + workspace bar opacity (0–100). Independent of wallpaper scrim. */
export const COMPOSER_OPACITY_STORAGE_KEY = "grok-app.composer-opacity";
/** File cards / code / user bubbles / resource controls (0–100). Independent of scrim. */
export const UI_OPACITY_STORAGE_KEY = "grok-app.ui-opacity";
/** Settings overlay fill over wallpaper (0–100). Independent of scrim. */
export const SETTINGS_OPACITY_STORAGE_KEY = "grok-app.settings-opacity";
/** Default matches the built-in gradient at full opacity. */
export const DEFAULT_WALLPAPER_SCRIM = 100;
/**
 * Settings overlay never drops below this mix / blur floor.
 * Workbench panes still follow the raw slider (0% stays fully clear).
 */
export const SETTINGS_WALLPAPER_FLOOR_PCT = 20;
/** Default matches previous full-scrim blur (22px / 14px). */
export const DEFAULT_WALLPAPER_BLUR = 100;
export const DEFAULT_COMPOSER_OPACITY = 100;
export const DEFAULT_UI_OPACITY = 100;
export const DEFAULT_SETTINGS_OPACITY = 100;

/** Accept common image types + short-loop video for wallpaper upload. */
export const WALLPAPER_ACCEPT =
  "image/jpeg,image/png,image/webp,image/gif,image/jpg,video/mp4,video/webm";

/** Longest edge after compress for still images (keeps IDB payload modest). */
export const WALLPAPER_MAX_EDGE = 1920;

/** Max still-image blob bytes after JPEG compress (~1.6 MiB payload). */
export const WALLPAPER_MAX_IMAGE_BYTES = 1_600_000;

/**
 * Reject image / gif source files larger than this before decode.
 * Imagine / X originals are often multi‑MB PNG; we still compress to
 * {@link WALLPAPER_MAX_IMAGE_BYTES} for IDB — the cap is only the source ceiling.
 */
export const WALLPAPER_MAX_SOURCE_BYTES = 40 * 1024 * 1024;

/** Reject video source files larger than this (videos are stored as-is). */
export const WALLPAPER_MAX_VIDEO_BYTES = 200 * 1024 * 1024;

/** Video mimetypes we accept for wallpaper (browser can autoplay when muted). */
export const WALLPAPER_ALLOWED_VIDEO_MIMES: ReadonlySet<string> = new Set([
  "video/mp4",
  "video/webm",
]);

export interface AppearanceStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** Minimal DOM surface so unit tests need no jsdom. */
export interface AppearanceRoot {
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  style?: {
    setProperty(name: string, value: string): void;
    removeProperty(name: string): void;
  };
}

/**
 * Clamp wallpaper scrim strength to 0–100 (integer).
 * 0 = no dimming (wallpaper fully clear); 100 = full built-in scrim.
 */
export function parseWallpaperScrim(raw: unknown): number {
  const n =
    typeof raw === "number"
      ? raw
      : typeof raw === "string"
        ? Number(raw)
        : NaN;
  if (!Number.isFinite(n)) return DEFAULT_WALLPAPER_SCRIM;
  return Math.max(0, Math.min(100, Math.round(n)));
}

export function loadWallpaperScrim(
  storage: AppearanceStorage = localStorage,
): number {
  try {
    return parseWallpaperScrim(storage.getItem(WALLPAPER_SCRIM_STORAGE_KEY));
  } catch {
    return DEFAULT_WALLPAPER_SCRIM;
  }
}

export function saveWallpaperScrim(
  storage: AppearanceStorage,
  value: number,
): void {
  storage.setItem(WALLPAPER_SCRIM_STORAGE_KEY, String(parseWallpaperScrim(value)));
}

/**
 * 20% opacity floor; remaining 80% tracks t in [0, 1].
 * Used by independent UI-surface / settings-overlay sliders (not wallpaper scrim).
 */
export function wallpaperFlooredMixPct(t: number): string {
  const clamped = Math.max(0, Math.min(1, t));
  return `${Math.round(SETTINGS_WALLPAPER_FLOOR_PCT + (100 - SETTINGS_WALLPAPER_FLOOR_PCT) * clamped)}%`;
}

export function parseComposerOpacity(raw: unknown): number {
  const n =
    typeof raw === "number"
      ? raw
      : typeof raw === "string"
        ? Number(raw)
        : NaN;
  if (!Number.isFinite(n)) return DEFAULT_COMPOSER_OPACITY;
  return Math.max(0, Math.min(100, Math.round(n)));
}

export function loadComposerOpacity(
  storage: AppearanceStorage = localStorage,
): number {
  try {
    return parseComposerOpacity(storage.getItem(COMPOSER_OPACITY_STORAGE_KEY));
  } catch {
    return DEFAULT_COMPOSER_OPACITY;
  }
}

export function saveComposerOpacity(
  storage: AppearanceStorage,
  value: number,
): void {
  storage.setItem(
    COMPOSER_OPACITY_STORAGE_KEY,
    String(parseComposerOpacity(value)),
  );
}

/** Direct mix % — not combined with wallpaper scrim. */
export function applyComposerOpacityToDocument(
  value: number,
  root: AppearanceRoot = document.documentElement,
): void {
  if (!root.style?.setProperty) return;
  root.style.setProperty(
    "--composer-opacity-mix",
    `${parseComposerOpacity(value)}%`,
  );
}

export function parseUiOpacity(raw: unknown): number {
  const n =
    typeof raw === "number"
      ? raw
      : typeof raw === "string"
        ? Number(raw)
        : NaN;
  if (!Number.isFinite(n)) return DEFAULT_UI_OPACITY;
  return Math.max(0, Math.min(100, Math.round(n)));
}

export function loadUiOpacity(storage: AppearanceStorage = localStorage): number {
  try {
    return parseUiOpacity(storage.getItem(UI_OPACITY_STORAGE_KEY));
  } catch {
    return DEFAULT_UI_OPACITY;
  }
}

export function saveUiOpacity(storage: AppearanceStorage, value: number): void {
  storage.setItem(UI_OPACITY_STORAGE_KEY, String(parseUiOpacity(value)));
}

/** 20% floor + 80% × slider; not combined with wallpaper scrim. */
export function applyUiOpacityToDocument(
  value: number,
  root: AppearanceRoot = document.documentElement,
): void {
  if (!root.style?.setProperty) return;
  root.style.setProperty(
    "--ui-opacity-mix",
    wallpaperFlooredMixPct(parseUiOpacity(value) / 100),
  );
}

export function parseSettingsOpacity(raw: unknown): number {
  const n =
    typeof raw === "number"
      ? raw
      : typeof raw === "string"
        ? Number(raw)
        : NaN;
  if (!Number.isFinite(n)) return DEFAULT_SETTINGS_OPACITY;
  return Math.max(0, Math.min(100, Math.round(n)));
}

export function loadSettingsOpacity(
  storage: AppearanceStorage = localStorage,
): number {
  try {
    return parseSettingsOpacity(storage.getItem(SETTINGS_OPACITY_STORAGE_KEY));
  } catch {
    return DEFAULT_SETTINGS_OPACITY;
  }
}

export function saveSettingsOpacity(
  storage: AppearanceStorage,
  value: number,
): void {
  storage.setItem(
    SETTINGS_OPACITY_STORAGE_KEY,
    String(parseSettingsOpacity(value)),
  );
}

/**
 * Settings overlay mix: 20% floor + 80% × slider; not combined with scrim.
 * Dark and light share the same mix so 100% is fully opaque on both.
 */
export function applySettingsOpacityToDocument(
  value: number,
  root: AppearanceRoot = document.documentElement,
): void {
  if (!root.style?.setProperty) return;
  const mix = wallpaperFlooredMixPct(parseSettingsOpacity(value) / 100);
  root.style.setProperty("--wallpaper-overlay-mix", mix);
  root.style.setProperty("--wallpaper-light-overlay-mix", mix);
  root.style.setProperty("--wallpaper-overlay-veil-opacity", "0");
}

/**
 * Apply scrim opacity as CSS vars on the root (veil + pane tint only).
 * Blur is independent — see {@link applyWallpaperBlurToDocument}.
 * Light keeps a weaker veil and clearer main pane than dark so a white
 * scrim does not wash the wallpaper gray.
 *
 * Derived mix/% vars avoid flaky `calc(% * var)` inside `color-mix`
 * in some WebViews. At 0, also sets `data-wallpaper-clear` so CSS can force
 * fully transparent pane fills (some engines leave a residual from 0% mix).
 * Right rail mix tracks the left sidebar curve. Chat cards keep a 20% floor
 * via {@link wallpaperFlooredMixPct}. Settings overlay mix is independent —
 * see {@link applySettingsOpacityToDocument}.
 */
export function applyWallpaperScrimToDocument(
  value: number,
  root: AppearanceRoot = document.documentElement,
): void {
  const next = parseWallpaperScrim(value);
  const t = next / 100;
  if (next <= 0) {
    root.setAttribute("data-wallpaper-clear", "1");
  } else {
    root.removeAttribute("data-wallpaper-clear");
  }
  if (!root.style?.setProperty) return;
  const sidebarMix = `${Math.round(58 * t)}%`;
  const lightSidebarMix = `${Math.round(72 * t)}%`;
  root.style.setProperty("--wallpaper-scrim-opacity", t.toFixed(3));
  root.style.setProperty("--wallpaper-mix-sidebar", sidebarMix);
  root.style.setProperty("--wallpaper-mix-main", `${Math.round(70 * t)}%`);
  root.style.setProperty("--wallpaper-mix-aside", sidebarMix);
  root.style.setProperty(
    "--wallpaper-mix-settings",
    `${Math.round(78 * t)}%`,
  );
  root.style.setProperty("--wallpaper-mix-card", wallpaperFlooredMixPct(t));
  root.style.setProperty(
    "--wallpaper-light-scrim-opacity",
    `${(0.45 * t).toFixed(3)}`,
  );
  root.style.setProperty("--wallpaper-light-mix-sidebar", lightSidebarMix);
  root.style.setProperty(
    "--wallpaper-light-mix-main",
    `${Math.round(24 * t)}%`,
  );
  root.style.setProperty("--wallpaper-light-mix-aside", lightSidebarMix);
  root.style.setProperty(
    "--wallpaper-light-mix-settings",
    `${Math.round(72 * t)}%`,
  );
  root.style.setProperty(
    "--wallpaper-sidebar-shadow-alpha",
    `${(0.56 * (1 - t)).toFixed(3)}`,
  );
}

/** Clamp wallpaper blur strength to 0–100 (integer). */
export function parseWallpaperBlur(raw: unknown): number {
  const n =
    typeof raw === "number"
      ? raw
      : typeof raw === "string"
        ? Number(raw)
        : NaN;
  if (!Number.isFinite(n)) return DEFAULT_WALLPAPER_BLUR;
  return Math.max(0, Math.min(100, Math.round(n)));
}

export function loadWallpaperBlur(
  storage: AppearanceStorage = localStorage,
): number {
  try {
    const raw = storage.getItem(WALLPAPER_BLUR_STORAGE_KEY);
    if (raw == null || raw === "") {
      // Migrate: blur used to track scrim 1:1 before the split.
      return loadWallpaperScrim(storage);
    }
    return parseWallpaperBlur(raw);
  } catch {
    return DEFAULT_WALLPAPER_BLUR;
  }
}

export function saveWallpaperBlur(
  storage: AppearanceStorage,
  value: number,
): void {
  storage.setItem(WALLPAPER_BLUR_STORAGE_KEY, String(parseWallpaperBlur(value)));
}

/**
 * Apply wallpaper blur as CSS px vars (media frost + overlay-drawer blur).
 * Independent of scrim opacity.
 */
export function applyWallpaperBlurToDocument(
  value: number,
  root: AppearanceRoot = document.documentElement,
): void {
  const next = parseWallpaperBlur(value);
  const t = next / 100;
  if (!root.style?.setProperty) return;
  root.style.setProperty(
    "--wallpaper-sidebar-blur",
    `${(22 * t).toFixed(1)}px`,
  );
  root.style.setProperty(
    "--wallpaper-settings-blur",
    `${(14 * t).toFixed(1)}px`,
  );
  const overlayBlurPx = Math.max(
    14 * (SETTINGS_WALLPAPER_FLOOR_PCT / 100),
    14 * t,
  );
  root.style.setProperty("--wallpaper-overlay-blur", `${overlayBlurPx.toFixed(1)}px`);
}

/* ═══════════════════════════════════════════════════════════════════════════
 * Wallpaper — Blob persisted in IndexedDB; meta mirrored to localStorage.
 * ═══════════════════════════════════════════════════════════════════════════ */

export type WallpaperKind = "image" | "video" | "color";

/**
 * Classic 绿豆沙 eye-care fill (RGB 199,237,204). Used as the color-picker
 * starting value — not auto-applied until the user picks a solid color.
 */
export const DEFAULT_WALLPAPER_COLOR = "#C7EDCC";

/**
 * Solid-fill presets: muted Morandi chips plus 绿豆沙 (#C7EDCC) as the
 * eye-care green. First-click starting color stays DEFAULT_WALLPAPER_COLOR.
 */
export const WALLPAPER_COLOR_PRESETS: readonly string[] = [
  "#E8B8B8",
  "#D9C0C4",
  "#E8DCC8",
  "#C7EDCC",
  "#B7C5D9",
  "#C9B8D4",
  "#C5C2BE",
  "#D4D4D2",
];

export function parseWallpaperColor(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const m = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.exec(
    raw.trim(),
  );
  if (!m) return null;
  let h = m[1]!;
  if (h.length === 3) {
    h = `${h[0]}${h[0]}${h[1]}${h[1]}${h[2]}${h[2]}`;
  } else if (h.length === 8) {
    h = h.slice(0, 6);
  }
  return `#${h.toUpperCase()}`;
}

/** Native `<input type="color">` requires lowercase `#rrggbb`. */
export function wallpaperColorInputValue(hex: string): string {
  return (parseWallpaperColor(hex) ?? DEFAULT_WALLPAPER_COLOR).toLowerCase();
}

export function isColorWallpaper(
  kind: WallpaperKind | null | undefined,
): boolean {
  return kind === "color";
}

export function makeColorWallpaperRecord(hex: string): WallpaperRecord {
  const color = parseWallpaperColor(hex) ?? DEFAULT_WALLPAPER_COLOR;
  return {
    kind: "color",
    mime: "text/plain",
    name: "color",
    createdAt: Date.now(),
    color,
  };
}

/** Hex fill for a color wallpaper, or null. */
export function wallpaperColorHex(
  record: Pick<WallpaperMeta, "kind" | "color"> | null | undefined,
): string | null {
  if (!record || record.kind !== "color") return null;
  return parseWallpaperColor(record.color) ?? DEFAULT_WALLPAPER_COLOR;
}

export interface WallpaperMeta {
  kind: WallpaperKind;
  /** Original mime (e.g. image/jpeg, image/gif, video/mp4). */
  mime: string;
  /** Original filename, for display in Settings. */
  name: string;
  /** Epoch ms when stored. */
  createdAt: number;
  /**
   * Intrinsic media pixels (from probe at upload / first decode).
   * Stored so render can layout focus before video metadata arrives —
   * avoids cover→absolute flash when entering settings / cold start.
   */
  width?: number;
  height?: number;
  /**
   * Optional pan/zoom focus (window-aspect crop). Omitted / default = cover
   * center. Stored in localStorage meta only — blob never rewritten on focus
   * edits (critical for large video wallpapers).
   */
  focus?: WallpaperFocus;
  /**
   * Optional video in/out points (seconds). Omitted = full video.
   * Playback seeks within the range; source is never re-encoded.
   */
  clip?: WallpaperClip;
  /** `#RRGGBB` when `kind` is `color`. */
  color?: string;
}

export interface WallpaperRecord extends WallpaperMeta {
  /** Present for image/video. Color fills have no blob. */
  blob?: Blob;
}

/**
 * Blob persistence backend. The real implementation uses IndexedDB; tests inject
 * an in-memory variant so no jsdom / fake-indexeddb is needed.
 */
export interface WallpaperBlobStorage {
  get(): Promise<Blob | null>;
  set(blob: Blob): Promise<void>;
  clear(): Promise<void>;
}

const IDB_NAME = "grok-app";
const IDB_VERSION = 1;
const IDB_STORE = "wallpaper";
const IDB_KEY = "current";

function openWallpaperIdb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    const req = indexedDB.open(IDB_NAME, IDB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.createObjectStore(IDB_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => resolve(null);
  });
}

function idbTx<T>(
  db: IDBDatabase,
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T | null> {
  return new Promise((resolve) => {
    const tx = db.transaction(IDB_STORE, mode);
    const req = run(tx.objectStore(IDB_STORE));
    tx.oncomplete = () => resolve(req.result as T | null);
    tx.onerror = () => resolve(null);
    tx.onabort = () => resolve(null);
  });
}

/** Default Blob storage backed by IndexedDB (browser runtime only). */
export const idbWallpaperBlobStorage: WallpaperBlobStorage = {
  async get() {
    const db = await openWallpaperIdb();
    if (!db) return null;
    return (await idbTx<Blob>(db, "readonly", (s) => s.get(IDB_KEY))) ?? null;
  },
  async set(blob: Blob) {
    const db = await openWallpaperIdb();
    if (!db) return;
    await idbTx(db, "readwrite", (s) => s.put(blob, IDB_KEY));
  },
  async clear() {
    const db = await openWallpaperIdb();
    if (!db) return;
    // Clear the whole store so no orphan wallpaper blobs keep disk quota.
    await idbTx(db, "readwrite", (s) => s.clear());
  },
};

/** In-memory Blob storage for unit tests (no IndexedDB required). */
export function memoryWallpaperBlobStorage(): WallpaperBlobStorage & {
  _blob: Blob | null;
} {
  let blob: Blob | null = null;
  return {
    _blob: null as Blob | null,
    async get() {
      return blob;
    },
    async set(b: Blob) {
      blob = b;
      this._blob = b;
    },
    async clear() {
      blob = null;
      this._blob = null;
    },
  };
}

interface WallpaperOptions {
  blobs?: WallpaperBlobStorage;
  meta?: AppearanceStorage;
}

function optsMeta(opts?: WallpaperOptions): AppearanceStorage {
  return opts?.meta ?? localStorage;
}

function optsBlobs(opts?: WallpaperOptions): WallpaperBlobStorage {
  return opts?.blobs ?? idbWallpaperBlobStorage;
}

/** Read wallpaper meta synchronously from localStorage (for boot, no flash). */
export function loadWallpaperMeta(
  storage: AppearanceStorage = localStorage,
): WallpaperMeta | null {
  try {
    const raw = storage.getItem(WALLPAPER_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    return normalizeWallpaperMeta(parsed);
  } catch {
    return null;
  }
}

function normalizeWallpaperMeta(value: unknown): WallpaperMeta | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  const kind = v.kind;
  const mime = v.mime;
  const name = v.name;
  const createdAt = v.createdAt;
  if (kind !== "image" && kind !== "video" && kind !== "color") return null;
  if (typeof mime !== "string" || typeof name !== "string") return null;
  if (typeof createdAt !== "number" || !Number.isFinite(createdAt)) return null;
  const color = kind === "color" ? parseWallpaperColor(v.color) : null;
  if (kind === "color" && !color) return null;
  const focus =
    v.focus !== undefined && v.focus !== null
      ? parseWallpaperFocus(v.focus)
      : undefined;
  // Drop default focus from meta to keep localStorage lean.
  const meta: WallpaperMeta = { kind, mime, name, createdAt };
  const width = v.width;
  const height = v.height;
  if (
    typeof width === "number" &&
    typeof height === "number" &&
    Number.isFinite(width) &&
    Number.isFinite(height) &&
    width > 0 &&
    height > 0
  ) {
    meta.width = Math.round(width);
    meta.height = Math.round(height);
  }
  if (
    focus &&
    (Math.abs(focus.cx - DEFAULT_WALLPAPER_FOCUS.cx) > 1e-6 ||
      Math.abs(focus.cy - DEFAULT_WALLPAPER_FOCUS.cy) > 1e-6 ||
      Math.abs(focus.zoom - DEFAULT_WALLPAPER_FOCUS.zoom) > 1e-6)
  ) {
    meta.focus = focus;
  }
  const clip = parseWallpaperClip(v.clip);
  if (clip) meta.clip = clip;
  if (color) meta.color = color;
  return meta;
}

function writeWallpaperMeta(
  storage: AppearanceStorage,
  meta: WallpaperMeta | null,
): void {
  if (!meta) {
    try {
      storage.setItem(WALLPAPER_STORAGE_KEY, "");
    } catch {
      /* ignore */
    }
    const rem = storage as AppearanceStorage & { removeItem?(k: string): void };
    try {
      rem.removeItem?.(WALLPAPER_STORAGE_KEY);
    } catch {
      /* ignore */
    }
    return;
  }
  storage.setItem(WALLPAPER_STORAGE_KEY, JSON.stringify(meta));
}

/** Read full record (meta from localStorage + blob from IDB). */
export async function loadWallpaperRecord(
  opts?: WallpaperOptions,
): Promise<WallpaperRecord | null> {
  const metaStore = optsMeta(opts);
  const blobStore = optsBlobs(opts);
  const meta = loadWallpaperMeta(metaStore);
  const blob = await blobStore.get();

  if (meta?.kind === "color") {
    if (blob) await blobStore.clear();
    return { ...meta };
  }

  // Split-brain / orphan cleanup so removed wallpapers do not keep quota:
  // meta without blob → drop meta; blob without meta → drop blob.
  if (meta && !blob) {
    writeWallpaperMeta(metaStore, null);
    return null;
  }
  if (!meta && blob) {
    await blobStore.clear();
    return null;
  }
  if (!meta || !blob) return null;
  return { ...meta, blob };
}

/** Persist record: blob → IDB, meta → localStorage. */
export async function saveWallpaper(
  record: WallpaperRecord,
  opts?: WallpaperOptions,
): Promise<void> {
  const { blob, ...meta } = record;
  writeWallpaperMeta(optsMeta(opts), meta);
  if (meta.kind === "color") {
    await optsBlobs(opts).clear();
    return;
  }
  if (!blob) {
    await optsBlobs(opts).clear();
    return;
  }
  await optsBlobs(opts).set(blob);
}

function cloneWallpaperMetaBase(meta: WallpaperMeta): WallpaperMeta {
  const next: WallpaperMeta = {
    kind: meta.kind,
    mime: meta.mime,
    name: meta.name,
    createdAt: meta.createdAt,
  };
  if (meta.width && meta.height) {
    next.width = meta.width;
    next.height = meta.height;
  }
  if (meta.focus) next.focus = meta.focus;
  if (meta.clip) next.clip = meta.clip;
  if (meta.color) next.color = meta.color;
  return next;
}

export type WallpaperAdjustPatch = {
  focus?: WallpaperFocus | null;
  /**
   * Video clip in seconds. Pass `null` to clear (full video).
   * Omit the field to leave the existing clip unchanged.
   */
  clip?: WallpaperClip | null;
  /** When provided, used to decide if clip is "full" and can be omitted. */
  duration?: number;
};

/**
 * Update focus / video clip in localStorage meta only (no IDB blob rewrite).
 * Returns the merged meta, or null if no wallpaper is stored.
 */
export function saveWallpaperFocus(
  focus: WallpaperFocus | null | undefined,
  opts?: WallpaperOptions,
): WallpaperMeta | null {
  return saveWallpaperAdjust({ focus }, opts);
}

/**
 * Patch wallpaper layout meta (focus + optional video clip) without rewriting
 * the blob — essential for large video wallpapers.
 */
export function saveWallpaperAdjust(
  patch: WallpaperAdjustPatch,
  opts?: WallpaperOptions,
): WallpaperMeta | null {
  const metaStore = optsMeta(opts);
  const meta = loadWallpaperMeta(metaStore);
  if (!meta) return null;
  const next = cloneWallpaperMetaBase(meta);

  if (patch.focus !== undefined) {
    delete next.focus;
    const nextFocus = patch.focus
      ? normalizeWallpaperFocus(patch.focus)
      : { ...DEFAULT_WALLPAPER_FOCUS };
    if (
      Math.abs(nextFocus.cx - DEFAULT_WALLPAPER_FOCUS.cx) > 1e-6 ||
      Math.abs(nextFocus.cy - DEFAULT_WALLPAPER_FOCUS.cy) > 1e-6 ||
      Math.abs(nextFocus.zoom - DEFAULT_WALLPAPER_FOCUS.zoom) > 1e-6
    ) {
      next.focus = nextFocus;
    }
  }

  if (patch.clip !== undefined) {
    delete next.clip;
    if (patch.clip) {
      const normalized =
        typeof patch.duration === "number" && patch.duration > 0
          ? normalizeWallpaperClip(patch.clip, patch.duration)
          : parseWallpaperClip(patch.clip);
      if (normalized) next.clip = normalized;
    }
  }

  writeWallpaperMeta(metaStore, next);
  return next;
}

/**
 * Persist intrinsic media size once known (no blob rewrite).
 * Used to backfill older wallpapers that predate width/height meta,
 * so subsequent mounts can layout without waiting for video metadata.
 */
export function saveWallpaperMediaSize(
  width: number,
  height: number,
  opts?: WallpaperOptions,
): WallpaperMeta | null {
  const metaStore = optsMeta(opts);
  const meta = loadWallpaperMeta(metaStore);
  if (!meta) return null;
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return meta;
  }
  const w = Math.round(width);
  const h = Math.round(height);
  if (meta.width === w && meta.height === h) return meta;
  const next = cloneWallpaperMetaBase(meta);
  next.width = w;
  next.height = h;
  writeWallpaperMeta(metaStore, next);
  return next;
}

/**
 * Clear both blob (IDB) and meta (localStorage).
 * After this, no wallpaper payload should remain on disk / in quota.
 */
export async function clearWallpaper(opts?: WallpaperOptions): Promise<void> {
  writeWallpaperMeta(optsMeta(opts), null);
  await optsBlobs(opts).clear();
}

/**
 * Toggle the `data-wallpaper` flag on `<html>`. Called from `main.tsx` for the
 * synchronous boot flag, and from `App.tsx` when the user changes wallpaper.
 * The actual media layer is rendered by React — this only drives CSS
 * (shell transparency + scrim + pane translucency).
 */
export function applyWallpaperFlag(
  present: boolean,
  root: AppearanceRoot = document.documentElement,
): void {
  if (present) {
    root.setAttribute("data-wallpaper", "1");
  } else {
    root.removeAttribute("data-wallpaper");
  }
}

/** Solid-color fill: chat column should show the paint, not a heavy pane mix. */
export function applyWallpaperColorFlag(
  present: boolean,
  root: AppearanceRoot = document.documentElement,
): void {
  if (present) {
    root.setAttribute("data-wallpaper-color", "1");
  } else {
    root.removeAttribute("data-wallpaper-color");
  }
}

export type WallpaperPrepareErrorCode =
  | "not_image"
  | "too_large"
  | "decode_failed"
  | "compress_failed"
  | "still_too_large"
  | "unsupported_video"
  | "video_too_large";

export class WallpaperPrepareError extends Error {
  readonly code: WallpaperPrepareErrorCode;
  constructor(code: WallpaperPrepareErrorCode, message?: string) {
    super(message ?? code);
    this.name = "WallpaperPrepareError";
    this.code = code;
  }
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new WallpaperPrepareError("decode_failed"));
    reader.onload = () => {
      const r = reader.result;
      if (typeof r !== "string") {
        reject(new WallpaperPrepareError("decode_failed"));
        return;
      }
      resolve(r);
    };
    reader.readAsDataURL(file);
  });
}

function loadHtmlImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new WallpaperPrepareError("decode_failed"));
    img.src = src;
  });
}

/** Probe video / gif intrinsic size without fully decoding frames. */
function probeMediaSize(
  blob: Blob,
  kind: "video" | "image",
): Promise<{ width: number; height: number } | null> {
  if (typeof document === "undefined") return Promise.resolve(null);
  const url = URL.createObjectURL(blob);
  return new Promise((resolve) => {
    let settled = false;
    const cleanup = () => {
      try {
        URL.revokeObjectURL(url);
      } catch {
        /* ignore */
      }
    };
    const finish = (size: { width: number; height: number } | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(size);
    };
    if (kind === "video") {
      const v = document.createElement("video");
      v.preload = "metadata";
      v.muted = true;
      v.playsInline = true;
      const done = (size: { width: number; height: number } | null) => {
        v.onloadedmetadata = null;
        v.onerror = null;
        v.removeAttribute("src");
        try {
          v.load();
        } catch {
          /* ignore */
        }
        finish(size);
      };
      v.onloadedmetadata = () => {
        const width = v.videoWidth;
        const height = v.videoHeight;
        done(width > 0 && height > 0 ? { width, height } : null);
      };
      v.onerror = () => done(null);
      // Safety timeout so a hung probe never blocks upload forever.
      window.setTimeout(() => done(null), 8000);
      v.src = url;
      return;
    }
    const img = new Image();
    img.onload = () => {
      const width = img.naturalWidth || img.width;
      const height = img.naturalHeight || img.height;
      finish(width > 0 && height > 0 ? { width, height } : null);
    };
    img.onerror = () => finish(null);
    img.src = url;
  });
}

function canvasToBlob(
  canvas: HTMLCanvasElement,
  type: string,
  quality: number,
): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (b) =>
        b
          ? resolve(b)
          : reject(new WallpaperPrepareError("compress_failed")),
      type,
      quality,
    );
  });
}

/**
 * Read a user-picked image / gif / video and return a durable WallpaperRecord.
 * - video/mp4|webm: stored as-is (browser can't re-encode); size-capped.
 * - image/gif: stored as-is to preserve animation.
 * - other still images: downscaled + JPEG-compressed to cap IDB payload.
 * Throws {@link WallpaperPrepareError} on validation / encode failure.
 */
export async function prepareWallpaperFromFile(file: File): Promise<WallpaperRecord> {
  const type = (file.type || "").toLowerCase();
  const name = file.name || "wallpaper";
  const createdAt = Date.now();

  // Video — store original (no in-browser transcode).
  if (type.startsWith("video/")) {
    if (!WALLPAPER_ALLOWED_VIDEO_MIMES.has(type)) {
      throw new WallpaperPrepareError("unsupported_video");
    }
    if (file.size > WALLPAPER_MAX_VIDEO_BYTES) {
      throw new WallpaperPrepareError("video_too_large");
    }
    const size = await probeMediaSize(file, "video");
    return {
      kind: "video",
      mime: type,
      name,
      createdAt,
      blob: file,
      ...(size
        ? { width: size.width, height: size.height }
        : {}),
    };
  }

  // Animated gif — preserve original blob so frames keep playing.
  if (type === "image/gif") {
    if (file.size > WALLPAPER_MAX_SOURCE_BYTES) {
      throw new WallpaperPrepareError("too_large");
    }
    const size = await probeMediaSize(file, "image");
    return {
      kind: "image",
      mime: type,
      name,
      createdAt,
      blob: file,
      ...(size
        ? { width: size.width, height: size.height }
        : {}),
    };
  }

  // Still image — downscale + JPEG compress.
  const nameOk = /\.(jpe?g|png|webp)$/i.test(name);
  if (type && !type.startsWith("image/")) {
    throw new WallpaperPrepareError("not_image");
  }
  if (!type.startsWith("image/") && !nameOk) {
    throw new WallpaperPrepareError("not_image");
  }
  if (file.size > WALLPAPER_MAX_SOURCE_BYTES) {
    throw new WallpaperPrepareError("too_large");
  }

  const rawUrl = await readFileAsDataUrl(file);
  const img = await loadHtmlImage(rawUrl);
  const w0 = img.naturalWidth || img.width;
  const h0 = img.naturalHeight || img.height;
  if (!w0 || !h0) throw new WallpaperPrepareError("decode_failed");

  const scale = Math.min(1, WALLPAPER_MAX_EDGE / Math.max(w0, h0));
  const w = Math.max(1, Math.round(w0 * scale));
  const h = Math.max(1, Math.round(h0 * scale));

  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new WallpaperPrepareError("compress_failed");
  ctx.drawImage(img, 0, 0, w, h);

  // Prefer JPEG for photos; keep reducing quality until under the byte cap.
  let quality = 0.85;
  let blob = await canvasToBlob(canvas, "image/jpeg", quality);
  while (blob.size > WALLPAPER_MAX_IMAGE_BYTES && quality > 0.45) {
    quality -= 0.1;
    blob = await canvasToBlob(canvas, "image/jpeg", quality);
  }
  if (blob.size > WALLPAPER_MAX_IMAGE_BYTES) {
    throw new WallpaperPrepareError("still_too_large");
  }
  return {
    kind: "image",
    mime: "image/jpeg",
    name,
    createdAt,
    blob,
    width: w,
    height: h,
  };
}
