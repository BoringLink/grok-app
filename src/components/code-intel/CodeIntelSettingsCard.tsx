import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { UiSwitch } from "@/components/settings/shared";
import * as hostApi from "@/lib/api";
import * as codeIntelApi from "@/lib/codeIntel/api";
import {
  loadCodeIntelSemanticEnabled,
  loadCodeIntelSymbolIndexEnabled,
  saveCodeIntelSemanticEnabled,
  saveCodeIntelSymbolIndexEnabled,
} from "@/lib/codeIntel/settingsPref";
import { createT, intlLocale, type Locale, type MessageKey } from "@/i18n";
import type { CodeIntelStatus } from "@/lib/codeIntel/types";
import { lspStatus, type LspServerState, type LspServerStatus } from "@/lib/codeIntel/lspSession";

const INDEX_POLL_INTERVAL_MS = 1_000;
const INDEX_POLL_TIMEOUT_MS = 60_000;

export function CodeIntelSettingsCard({
  locale,
  projectPath,
  remote = false,
}: {
  locale: Locale;
  projectPath?: string | null;
  remote?: boolean;
}) {
  const tr = useMemo(() => createT(locale), [locale]);
  const t = useCallback(
    (key: MessageKey, vars?: Record<string, string | number>) => tr(key, vars),
    [tr],
  );
  const [symbolIndexEnabled, setSymbolIndexEnabled] = useState(
    loadCodeIntelSymbolIndexEnabled,
  );
  const [semanticEnabled, setSemanticEnabled] = useState(loadCodeIntelSemanticEnabled);
  const [status, setStatus] = useState<CodeIntelStatus | null>(null);
  const [lspServers, setLspServers] = useState<LspServerStatus[]>([]);
  const [lspConfigErrors, setLspConfigErrors] = useState<string[]>([]);
  const [lspLoading, setLspLoading] = useState(true);
  const [lspError, setLspError] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [requestError, setRequestError] = useState<MessageKey | null>(null);
  const [recentError, setRecentError] = useState(false);
  const [rebuildSucceeded, setRebuildSucceeded] = useState(false);
  const [lastRebuildDurationMs, setLastRebuildDurationMs] = useState<number | null>(null);
  const pollIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const pollInFlightRef = useRef(false);
  const mountedRef = useRef(false);
  const projectPathRef = useRef(projectPath);
  projectPathRef.current = projectPath;

  const stopPolling = useCallback(() => {
    if (pollIntervalRef.current !== null) {
      clearInterval(pollIntervalRef.current);
      pollIntervalRef.current = null;
    }
    pollInFlightRef.current = false;
  }, []);

  const startPolling = useCallback(
    (path: string, startedAt: number) => {
      stopPolling();
      pollIntervalRef.current = setInterval(() => {
        if (pollInFlightRef.current) return;
        if (Date.now() - startedAt >= INDEX_POLL_TIMEOUT_MS) {
          stopPolling();
          setBusy(false);
          setRecentError(true);
          setRequestError("settings.codeIntel.rebuildTimeout");
          return;
        }

        pollInFlightRef.current = true;
        void codeIntelApi
          .codeIntelStatus(path)
          .then((nextStatus) => {
            if (!mountedRef.current || projectPathRef.current !== path) return;
            setStatus(nextStatus);
            if (!nextStatus.building) {
              stopPolling();
              setBusy(false);
              setRecentError(false);
              setRequestError(null);
              setLastRebuildDurationMs(Date.now() - startedAt);
              setRebuildSucceeded(true);
            }
          })
          .catch(() => {
            if (!mountedRef.current || projectPathRef.current !== path) return;
            setRecentError(true);
            setRequestError("settings.codeIntel.rebuildFailed");
          })
          .finally(() => {
            pollInFlightRef.current = false;
          });
      }, INDEX_POLL_INTERVAL_MS);
    },
    [stopPolling],
  );

  const isDesktop = hostApi.isTauri();
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopPolling();
    };
  }, [stopPolling]);

  useEffect(() => {
    let active = true;
    const path = projectPath?.trim();
    stopPolling();
    setStatus(null);
    setLoading(true);
    setBusy(false);
    setRequestError(null);
    setRecentError(false);
    setRebuildSucceeded(false);
    setLastRebuildDurationMs(null);

    if (!path || !isDesktop || !symbolIndexEnabled || remote) {
      setLoading(false);
      return () => {
        active = false;
      };
    }

    void codeIntelApi
      .codeIntelStatus(path)
      .then((nextStatus) => {
        if (active) setStatus(nextStatus);
      })
      .catch(() => {
        if (active) setRequestError("settings.codeIntel.loadFailed");
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
      stopPolling();
    };
  }, [isDesktop, projectPath, remote, stopPolling, symbolIndexEnabled]);

  useEffect(() => {
    let active = true;
    const path = projectPath?.trim();
    setLspServers([]);
    setLspConfigErrors([]);
    setLspLoading(!!path && isDesktop && !remote);
    setLspError(false);
    if (!path || !isDesktop || remote) return () => {
      active = false;
    };

    void lspStatus(path)
      .then((nextStatus) => {
        if (!active) return;
        setLspServers(nextStatus.servers);
        setLspConfigErrors(nextStatus.configErrors);
      })
      .catch(() => {
        if (active) setLspError(true);
      })
      .finally(() => {
        if (active) setLspLoading(false);
      });

    return () => {
      active = false;
    };
  }, [isDesktop, projectPath, remote]);

  const onSymbolIndexChange = (enabled: boolean) => {
    setSymbolIndexEnabled(enabled);
    saveCodeIntelSymbolIndexEnabled(enabled);
    const path = projectPath?.trim();
    if (!enabled && isDesktop && path) {
      void codeIntelApi.codeIntelCancel(path).catch((error) => {
        console.error("[code-intel] failed to cancel index build", error);
      });
    }
  };

  const onSemanticChange = (enabled: boolean) => {
    setSemanticEnabled(enabled);
    saveCodeIntelSemanticEnabled(enabled);
  };

  const lspStateLabel = (state: LspServerState): MessageKey => ({
    ready: "codeIntel.lsp.stateReady",
    stopped: "codeIntel.lsp.stateStopped",
    starting: "codeIntel.lsp.stateStarting",
    failed: "codeIntel.lsp.stateFailed",
  } satisfies Record<LspServerState, MessageKey>)[state];

  const rebuild = async () => {
    const path = projectPath?.trim();
    if (!path || !isDesktop || !symbolIndexEnabled || remote || busy) return;

    const startedAt = Date.now();
    setBusy(true);
    setRequestError(null);
    setRecentError(false);
    setRebuildSucceeded(false);
    setLastRebuildDurationMs(null);

    try {
      const reindexStatus = await codeIntelApi.codeIntelReindex(path);
      if (!mountedRef.current || projectPathRef.current !== path) return;
      setStatus(reindexStatus);

      if (reindexStatus.building) {
        startPolling(path, startedAt);
        return;
      }

      const refreshedStatus = await codeIntelApi.codeIntelStatus(path);
      if (!mountedRef.current || projectPathRef.current !== path) return;
      setStatus(refreshedStatus);
      if (refreshedStatus.building) {
        startPolling(path, startedAt);
        return;
      }
      setBusy(false);
      setLastRebuildDurationMs(Date.now() - startedAt);
      setRebuildSucceeded(true);
    } catch {
      if (!mountedRef.current || projectPathRef.current !== path) return;
      setBusy(false);
      setRecentError(true);
      setRequestError("settings.codeIntel.rebuildFailed");
    }
  };

  const formatCount = (value: number) =>
    new Intl.NumberFormat(intlLocale(locale)).format(value);
  const formatBuildDate = (value: number) => {
    if (!Number.isFinite(value) || value <= 0) return "—";
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? "—" : date.toLocaleString(intlLocale(locale));
  };
  const formatDuration = (value: number | null) => {
    if (value === null) return "—";
    const seconds = new Intl.NumberFormat(intlLocale(locale), {
      maximumFractionDigits: 1,
    }).format(value / 1_000);
    return tr("settings.codeIntel.durationValue", { seconds });
  };

  const buttonDisabled =
    !projectPath?.trim() ||
    remote ||
    !isDesktop ||
    loading ||
    busy ||
    status?.building === true ||
    !symbolIndexEnabled;

  return (
    <div
      className="settings-row settings-row--stack settings-code-intel-card"
      id="settings-anchor-codeIntel"
    >
      <div className="settings-row__text">
        <div className="settings-row__label">{t("settings.codeIntel.title")}</div>
        <div className="settings-row__desc">
          {t("settings.codeIntel.description")}
        </div>
      </div>

      {remote ? (
        <div className="ext-alert ext-alert--warn" role="status">
          <p className="ext-alert__body">{t("settings.codeIntel.remoteUnavailable")}</p>
        </div>
      ) : null}

      <div className="settings-row">
        <div className="settings-row__text">
          <div className="settings-row__label">
            {t("settings.codeIntel.symbolIndex")}
          </div>
          <div className="settings-row__desc">
            {t("settings.codeIntel.symbolIndexDesc")}
          </div>
        </div>
        <UiSwitch
          checked={symbolIndexEnabled}
          label={t("settings.codeIntel.symbolIndex")}
          onChange={onSymbolIndexChange}
        />
      </div>

      <div className="settings-row">
        <div className="settings-row__text">
          <div className="settings-row__label">
            {t("settings.codeIntel.semantic")}
          </div>
          <div className="settings-row__desc">
            {t("settings.codeIntel.semanticDesc")}
          </div>
        </div>
        <UiSwitch
          checked={semanticEnabled}
          label={t("settings.codeIntel.semantic")}
          onChange={onSemanticChange}
        />
      </div>

      <div className="settings-row__hint" aria-label={t("codeIntel.lsp.title")}>
        <div className="settings-row__label">{t("codeIntel.lsp.title")}</div>
        {lspLoading ? (
          <p role="status">{t("codeIntel.lsp.loading")}</p>
        ) : null}
        {lspError ? (
          <p role="alert">{t("codeIntel.lsp.unavailable")}</p>
        ) : null}
        {!lspLoading && !lspError && projectPath?.trim() && isDesktop &&
        lspServers.length === 0 && lspConfigErrors.length === 0 ? (
          <p role="status">{t("codeIntel.lsp.empty")}</p>
        ) : null}
        {lspServers.map((server) => (
          <div className="settings-config-edit__badges" key={server.id}>
            <strong>{server.name}</strong>
            <span className="ext-badge">
              {t(server.source === "project" ? "codeIntel.lsp.sourceProject" : "codeIntel.lsp.sourceUser")}
            </span>
            <span className="ext-badge ext-badge--muted">{t(lspStateLabel(server.state))}</span>
            {server.command ? (
              <code
                className="settings-code-intel-card__command"
                title={[server.command, ...(server.args ?? [])].join(" ")}
              >
                {[server.command, ...(server.args ?? [])].join(" ")}
              </code>
            ) : null}
            {server.reason ? (
              <p className="settings-row__hint">
                {t("codeIntel.lsp.failureReason", { reason: server.reason })}
              </p>
            ) : null}
          </div>
        ))}
        {lspConfigErrors.length ? (
          <div>
            <div className="settings-row__label">{t("codeIntel.lsp.configurationErrors")}</div>
            {lspConfigErrors.map((reason, index) => (
              <p className="settings-row__hint" key={`${reason}:${index}`}>
                {t("codeIntel.lsp.failureReason", { reason })}
              </p>
            ))}
          </div>
        ) : null}
      </div>

      {loading ? (
        <p className="settings-row__hint" role="status">
          {t("settings.codeIntel.loading")}
        </p>
      ) : null}
      {!projectPath?.trim() ? (
        <div className="ext-alert ext-alert--warn" role="status">
          <p className="ext-alert__body">{t("settings.codeIntel.noProject")}</p>
        </div>
      ) : null}
      {projectPath?.trim() && !isDesktop ? (
        <div className="ext-alert ext-alert--warn" role="status">
          <p className="ext-alert__body">{t("settings.codeIntel.needTauri")}</p>
        </div>
      ) : null}
      {requestError && !recentError ? (
        <div className="ext-alert ext-alert--error" role="alert">
          <p className="ext-alert__body">{t(requestError)}</p>
        </div>
      ) : null}
      {recentError && requestError ? (
        <div className="ext-alert ext-alert--error" role="alert">
          <div className="ext-alert__title">{t("settings.codeIntel.recentError")}</div>
          <p className="ext-alert__body">{t(requestError)}</p>
        </div>
      ) : null}
      {rebuildSucceeded ? (
        <p className="settings-row__hint" role="status">
          {t("settings.codeIntel.rebuildSuccess")}
        </p>
      ) : null}

      {status ? (
        <>
          <div className="settings-config-edit__badges">
            <span className="ext-badge ext-badge--muted">
              {status.building
                ? t("settings.codeIntel.building")
                : t("settings.codeIntel.ready")}
            </span>
            <span className="ext-badge">
              {t("settings.codeIntel.files", {
                count: formatCount(status.indexedFiles),
              })}
            </span>
            <span className="ext-badge">
              {t("settings.codeIntel.symbols", {
                count: formatCount(status.symbolCount),
              })}
            </span>
            <span className="ext-badge">
              {t("settings.codeIntel.lastBuild", {
                date: formatBuildDate(status.lastBuildMs),
              })}
            </span>
            <span className="ext-badge">
              {t("settings.codeIntel.duration", {
                duration: formatDuration(lastRebuildDurationMs),
              })}
            </span>
            <span className="ext-badge">
              {t("settings.codeIntel.languages", {
                languages: status.languages.length
                  ? status.languages.join(", ")
                  : "—",
              })}
            </span>
          </div>
          <div className="settings-row__hint">
            <span>{t("settings.codeIntel.database")}: </span>
            <code
              className="settings-code-intel-card__path"
              title={status.dbPath || undefined}
              style={{
                display: "inline-block",
                maxWidth: "min(100%, 36rem)",
                overflow: "hidden",
                textOverflow: "ellipsis",
                verticalAlign: "bottom",
                whiteSpace: "nowrap",
              }}
            >
              {status.dbPath || "—"}
            </code>
          </div>
        </>
      ) : null}

      <div className="settings-row__hint">
        <div className="settings-row__label">
          {t("settings.codeIntel.cleanup")}
        </div>
        <ul>
          <li>{t("settings.codeIntel.cleanupInvalid")}</li>
          <li>{t("settings.codeIntel.cleanupRetention")}</li>
          <li>{t("settings.codeIntel.cleanupLimit")}</li>
        </ul>
      </div>

      <button
        type="button"
        className="btn btn--ghost btn--sm"
        disabled={buttonDisabled}
        onClick={() => void rebuild()}
      >
        {busy
          ? t("settings.codeIntel.rebuilding")
          : t("settings.codeIntel.rebuild")}
      </button>
    </div>
  );
}
