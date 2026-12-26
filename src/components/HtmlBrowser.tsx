/**
 * Local HTML preview for the resource pane.
 *
 * Nested Tauri WebViews are possible but heavy (positioning, z-index, lifecycle).
 * WKWebView also blocks `file://` inside the main app iframe → blank page.
 *
 * Reliable approach for local reports:
 * render host-provided HTML text or fetch via loopback media HTTP (`srcDoc`).
 */

import { useEffect, useState } from "react";
import { isTauri } from "@/lib/api";
import {
  ensureMediaEndpoint,
  localPathToMediaHttpUrl,
} from "@/lib/imageSrc";
import { fetchViaRange } from "@/lib/filePreviewSrc";

export interface HtmlBrowserProps {
  title?: string;
  /** Absolute filesystem path (for fetch fallback). */
  absolutePath?: string | null;
  /** Full HTML document from host read (preferred). */
  html?: string | null;
  className?: string;
}

async function fetchHtmlText(absolutePath: string): Promise<string> {
  if (!isTauri()) {
    throw new Error("Tauri required to load local HTML");
  }
  // Loopback media HTTP is token + path_scope gated; Tauri's asset:// protocol
  // is restricted to app cache/temp/resource dirs so it never probes ~/Documents.
  await ensureMediaEndpoint();
  const url = localPathToMediaHttpUrl(absolutePath);
  if (!url) {
    throw new Error("media endpoint unavailable");
  }
  // Non-image files over 2 MiB return 206 Partial Content on a plain GET;
  // assemble bounded ranges so large HTML reports never truncate silently.
  const buffer = await fetchViaRange(url, { kind: "html" });
  return new TextDecoder("utf-8").decode(buffer);
}

export function HtmlBrowser({
  title = "HTML",
  absolutePath,
  html,
  className = "",
}: HtmlBrowserProps) {
  const [doc, setDoc] = useState<string>(html?.trim() ? html : "");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(!html?.trim() && !!absolutePath);

  useEffect(() => {
    if (html?.trim()) {
      setDoc(html);
      setError(null);
      setLoading(false);
      return;
    }
    if (!absolutePath) {
      setDoc("");
      setError("no HTML content");
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    void fetchHtmlText(absolutePath)
      .then((text) => {
        if (cancelled) return;
        setDoc(text);
        setLoading(false);
      })
      .catch((e) => {
        if (cancelled) return;
        setError(String(e));
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [html, absolutePath]);

  if (loading) {
    return (
      <div className={"rp-preview-browser rp-preview-browser--msg " + className}>
        <div className="rp-preview__msg">Loading…</div>
      </div>
    );
  }

  if (error || !doc) {
    return (
      <div className={"rp-preview-browser rp-preview-browser--msg " + className}>
        <div className="rp-preview__msg" role="alert">
          {error || "Empty HTML"}
        </div>
      </div>
    );
  }

  return (
    <iframe
      className={
        "rp-preview__frame rp-preview__frame--browser " + className
      }
      title={title}
      // Full document; no sandbox so inline scripts (copy buttons) work
      srcDoc={doc}
      allow="clipboard-read; clipboard-write; fullscreen"
    />
  );
}
