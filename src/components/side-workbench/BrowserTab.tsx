import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createT, type Locale } from "@/i18n";
import { EmbeddedBrowser, sideBrowserWebviewLabel } from "@/components/EmbeddedBrowser";
import {
  IconClick,
  IconCode,
  IconExternalLink,
  IconRefresh,
  IconTrash,
} from "@/components/icons";
import { Tip } from "@/components/ui/tooltip";
import { Spinner } from "@/components/ui/spinner";
import { useBrowserPicker } from "@/hooks/useBrowserPicker";
import { useBrowserDevtoolsPanel } from "@/hooks/useBrowserDevtoolsPanel";
import * as api from "@/lib/api";
import { isLoopbackHttpUrl, normalizeBrowserUrl } from "@/lib/sshLoopbackUrl";
import { clearCookiesNotice } from "@/lib/sideBrowser/picker";
import { BrowserElementPanel } from "./BrowserElementPanel";

export type BrowserTabProps = {
  locale: Locale | string;
  tabId: string;
  sideBrowserLabel?: string;
  url?: string;
  title?: string;
  active?: boolean;
  sshAlias?: string | null;
  onUrlChange?: (url: string, title?: string) => void;
};

type UrlKeyEvent = {
  nativeEvent?: { isComposing?: boolean; keyCode?: number };
  isComposing?: boolean;
};

function isImeKeyEvent(event: UrlKeyEvent): boolean {
  return !!(
    event.isComposing ||
    event.nativeEvent?.isComposing ||
    event.nativeEvent?.keyCode === 229
  );
}

export function BrowserTab({
  locale,
  tabId,
  sideBrowserLabel,
  url: initialUrl = "",
  title,
  active = true,
  sshAlias = null,
  onUrlChange,
}: BrowserTabProps) {
  const tr = useMemo(() => createT(locale as Locale), [locale]);
  const preferHttpLoopback = !!sshAlias?.trim();
  const initial = initialUrl.trim();
  const [url, setUrl] = useState(() =>
    initial ? normalizeBrowserUrl(initial, { preferHttpLoopback }) : "",
  );
  const [draft, setDraft] = useState(url);
  // 隧道后的地址只供 WebView 使用；地址栏和 tab 元数据保留远端 URL。
  const [viewUrl, setViewUrl] = useState(() =>
    sshAlias && url ? "" : url,
  );
  const [tunnelOn, setTunnelOn] = useState(false);
  const [tunnelError, setTunnelError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [loading, setLoading] = useState(!!url);
  const [pickerEnabled, setPickerEnabled] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const composingRef = useRef(false);
  const justFocusedRef = useRef(false);
  const noticeTimerRef = useRef(0);
  const webviewLabel = sideBrowserLabel ?? sideBrowserWebviewLabel(tabId);
  const picker = useBrowserPicker(
    webviewLabel,
    pickerEnabled && !!url,
    active,
    loading,
  );
  const devtools = useBrowserDevtoolsPanel(
    webviewLabel,
    !!url && !!viewUrl,
    active,
    loading,
  );

  const showNotice = useCallback((message: string) => {
    setNotice(message);
    window.clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = window.setTimeout(() => setNotice(null), 4200);
  }, []);

  useEffect(
    () => () => window.clearTimeout(noticeTimerRef.current),
    [],
  );

  const applyUrl = useCallback(
    async (raw: string, forceReload: boolean) => {
      const input = raw.trim();
      if (!input) return;
      const nextUrl = normalizeBrowserUrl(input, { preferHttpLoopback });
      setDraft(nextUrl);
      const alias = sshAlias?.trim() ?? "";
      let nextViewUrl = nextUrl;
      let tunneled = false;
      let error: string | null = null;

      if (alias && api.isTauri()) {
        try {
          const prepared = await api.sshBrowserPrepare(alias, nextUrl);
          if (prepared.ok && prepared.url) {
            nextViewUrl = prepared.url;
            tunneled = prepared.tunneled;
          } else {
            error = prepared.error?.trim() || tr("side.browser.sshTunnelHint");
          }
        } catch (cause) {
          error = cause instanceof Error ? cause.message : String(cause);
        }
      }

      if (alias && isLoopbackHttpUrl(nextUrl) && !tunneled) {
        setTunnelOn(false);
        setTunnelError(error || tr("side.browser.sshTunnelHint"));
        setUrl(nextUrl);
        setLoading(false);
        onUrlChange?.(nextUrl, nextUrl);
        return;
      }

      setTunnelOn(tunneled);
      setTunnelError(error);
      if (nextUrl === url && nextViewUrl === viewUrl) {
        if (forceReload) {
          setLoading(true);
          if (api.isTauri()) {
            // 刷新本身在页面上足够明显，不再额外弹「页面已刷新」。
            void api.sideBrowserHardReload(webviewLabel)
              .catch((cause) => showNotice(String(cause)));
          } else {
            setReloadKey((value) => value + 1);
          }
        }
        return;
      }

      setLoading(true);
      setUrl(nextUrl);
      setViewUrl(nextViewUrl);
      onUrlChange?.(nextUrl, nextUrl);
    },
    [onUrlChange, preferHttpLoopback, showNotice, sshAlias, tr, url, viewUrl, webviewLabel],
  );

  useEffect(() => {
    if (!url) return;
    void applyUrl(url, false);
  }, [applyUrl, url]);

  const commit = () => {
    void applyUrl(draft, true);
  };

  const hardReload = () => {
    if (!url) return;
    setDraft(url);
    setLoading(true);
    if (!api.isTauri()) {
      setReloadKey((value) => value + 1);
      return;
    }
    void api.sideBrowserHardReload(webviewLabel)
      .catch((error) => showNotice(String(error)));
  };

  const toggleDevtools = async () => {
    if (!url) return;
    const error = await devtools.toggle();
    if (error) showNotice(error);
  };

  const clearCookies = async () => {
    if (!url) return;
    try {
      const result = await api.sideBrowserClearCookies(webviewLabel);
      const message = clearCookiesNotice(result.cleared, (key) => tr(key));
      showNotice(result.note ? `${message} ${result.note}` : message);
    } catch {
      showNotice(tr("side.browser.cookiesFailed"));
    }
  };

  const openExternal = () => {
    if (!url) return;
    const externalUrl = tunnelOn ? viewUrl : url;
    void api.openExternalUrl(externalUrl).catch(() => {
      window.open(externalUrl, "_blank", "noopener,noreferrer");
    });
  };

  const toolbarDisabled = !url || !viewUrl;
  const pickerLabel = tr(
    pickerEnabled ? "side.browser.pickerOff" : "side.browser.pickerOn",
  );

  return (
    <div
      className="sw-browser embedded-browser"
      data-testid="side-browser-tab"
      data-tab-id={tabId}
      data-webview-label={webviewLabel}
      data-page-loading={loading ? "1" : "0"}
      data-ssh-alias={sshAlias || ""}
      data-ssh-tunneled={tunnelOn ? "1" : "0"}
    >
      <div className="embedded-browser__bar">
        <div className="rp-tree-search sw-browser__url-wrap">
          <input
            className="sw-browser__url"
            type="text"
            inputMode="url"
            autoComplete="off"
            spellCheck={false}
            value={draft}
            placeholder={tr("side.browser.urlPlaceholder")}
            onChange={(event) => setDraft(event.target.value)}
            onFocus={(event) => {
              // 第一次进入地址栏：整条 URL 选中，方便直接 ⌘/Ctrl+C 复制。
              justFocusedRef.current = true;
              event.currentTarget.select();
            }}
            onClick={(event) => {
              // mouseup 会把刚选中的范围收成一个光标，所以聚焦后的第一次点击
              // 再选一次。已聚焦时不再重选 —— 否则用户永远没法点进 URL 中间改字。
              if (!justFocusedRef.current) return;
              justFocusedRef.current = false;
              event.currentTarget.select();
            }}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={() => {
              window.setTimeout(() => {
                composingRef.current = false;
              }, 0);
            }}
            onKeyDown={(event) => {
              if (
                event.key !== "Enter" ||
                composingRef.current ||
                isImeKeyEvent(event)
              ) {
                return;
              }
              event.preventDefault();
              commit();
            }}
            aria-label={tr("side.browser.urlAria")}
            data-testid="side-browser-url"
          />
        </div>
        <Tip label={tr("side.browser.hardReload")}>
          <button
            type="button"
            className="chrome-btn"
            onClick={hardReload}
            aria-label={tr("side.browser.hardReload")}
            aria-busy={loading}
            disabled={toolbarDisabled}
            data-testid="side-browser-reload"
          >
            <span className={loading ? "embedded-browser__reload-spin" : undefined}>
              <IconRefresh size={14} />
            </span>
          </button>
        </Tip>
        <Tip label={pickerLabel}>
          <button
            type="button"
            className={"chrome-btn main__pane-toggle" + (pickerEnabled ? " is-on" : "")}
            aria-pressed={pickerEnabled}
            onClick={() => setPickerEnabled((value) => !value)}
            aria-label={pickerLabel}
            disabled={toolbarDisabled}
          >
            <IconClick size={14} />
          </button>
        </Tip>
        <Tip label={tr("side.browser.clearCookies")}>
          <button
            type="button"
            className="chrome-btn"
            onClick={() => void clearCookies()}
            aria-label={tr("side.browser.clearCookies")}
            disabled={toolbarDisabled}
          >
            <IconTrash size={14} />
          </button>
        </Tip>
        <Tip label={tr("side.browser.devtools")}>
          <button
            type="button"
            className={"chrome-btn" + (devtools.open ? " is-on" : "")}
            onClick={() => void toggleDevtools()}
            aria-pressed={devtools.open}
            aria-label={tr("side.browser.devtools")}
            disabled={toolbarDisabled}
          >
            <IconCode size={14} />
          </button>
        </Tip>
        <Tip label={tr("resources.openExternal")}>
          <button
            type="button"
            className="chrome-btn"
            onClick={openExternal}
            aria-label={tr("resources.openExternal")}
            disabled={toolbarDisabled}
          >
            <IconExternalLink size={14} />
          </button>
        </Tip>
      </div>

      {sshAlias && (tunnelOn || tunnelError) ? (
        <div
          className={"sw-terminal__notice" + (tunnelError ? " rp__error" : "")}
          role="status"
          data-testid="side-browser-ssh-tunnel"
          data-tunneled={tunnelOn ? "1" : "0"}
        >
          <span className="sw-terminal__notice-text">
            {tunnelError || tr("side.browser.sshTunnel", { alias: sshAlias })}
          </span>
        </div>
      ) : null}

      {notice || (pickerEnabled && picker.notice) ? (
        <div className="sw-terminal__notice" role="status">
          <span className="sw-terminal__notice-text">
            {notice || picker.notice}
          </span>
        </div>
      ) : null}

      {pickerEnabled && url ? (
        <BrowserElementPanel
          locale={locale}
          descriptor={picker.descriptor}
          onNotice={showNotice}
        />
      ) : null}

      {url && viewUrl ? (
        <div className="embedded-browser__host sw-browser__host">
          <EmbeddedBrowser
            url={viewUrl}
            title={title}
            locale={locale as Locale}
            active={active}
            instanceId={tabId}
            sideBrowserLabel={sideBrowserLabel}
            reloadKey={reloadKey}
            onLoadingChange={setLoading}
            className="sw-browser__embed"
          />
        </div>
      ) : url ? (
        <div className="embedded-browser__host sw-browser__host">
          <div className="embedded-browser__loading" role="status">
            <Spinner size={16} />
            <span>{tr("resources.browserLoading")}</span>
          </div>
        </div>
      ) : (
        <div
          className="embedded-browser__host sw-browser__host sw-browser__empty"
          data-testid="side-browser-empty"
        >
          <p>{tr("side.browser.emptyHint")}</p>
        </div>
      )}
    </div>
  );
}
