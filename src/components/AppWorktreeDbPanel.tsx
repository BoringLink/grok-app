/**
 * Settings → Runtime → CLI: App 侧 worktree 登记库（`{app_data}/worktrees.json`）。
 *
 * CLI 的 `worktrees.db` 只覆盖 shared 模式；agent-home 模式下由 App 用
 * `git worktree add` 建在主检出旁边的 worktree 只登记在这里。collect 的所有权
 * 依据也来自这张表。
 */

import { useCallback, useEffect, useState } from "react";
import type { MessageKey, Vars } from "@/i18n";
import { GlassModal } from "@/components/GlassModal";
import * as api from "@/lib/api";
import type { AppWorktreeListResult } from "@/lib/api";

export function AppWorktreeDbPanel({
  t,
}: {
  t: (k: MessageKey, vars?: Vars) => string;
}) {
  const [res, setRes] = useState<AppWorktreeListResult | null>(null);
  const [busy, setBusy] = useState<"refresh" | "cleanup" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [confirmCleanup, setConfirmCleanup] = useState(false);

  const refresh = useCallback(async () => {
    if (!api.isTauri()) return;
    setBusy("refresh");
    setError(null);
    try {
      setRes(await api.appWorktreesList());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const dbPath = res?.dbPath?.trim() || "";
  const worktrees = res?.worktrees ?? [];
  const staleCount = worktrees.filter((w) => w.status !== "ok").length;

  const onCopyPath = async () => {
    if (!dbPath) return;
    try {
      await navigator.clipboard.writeText(dbPath);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const onRevealPath = async () => {
    if (!dbPath) return;
    try {
      await api.pathReveal(dbPath);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const onCleanup = async () => {
    if (!api.isTauri()) return;
    setBusy("cleanup");
    setError(null);
    setNote(null);
    setConfirmCleanup(false);
    try {
      const out = await api.appWorktreesRebuild();
      setNote(
        t("settings.appWorktreeDb.cleanupDone", { n: String(out.removed) }),
      );
      setRes(await api.appWorktreesList());
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : t("settings.appWorktreeDb.cleanupFailed"),
      );
    } finally {
      setBusy(null);
    }
  };

  if (!api.isTauri()) {
    return (
      <div className="settings-card" id="settings-anchor-appWorktreeDb">
        <div className="settings-row">
          <div className="settings-row__text">
            <div className="settings-row__label">
              {t("settings.appWorktreeDb.title")}
            </div>
            <div className="settings-row__desc">
              {t("settings.appWorktreeDb.desktopOnly")}
            </div>
          </div>
        </div>
      </div>
    );
  }

  const loading = busy === "refresh" && !res;
  const statusKey = (status: string): MessageKey =>
    status === "ok"
      ? "settings.appWorktreeDb.statusOk"
      : status === "missing"
        ? "settings.appWorktreeDb.statusMissing"
        : "settings.appWorktreeDb.statusUnregistered";

  return (
    <>
      <div className="settings-card" id="settings-anchor-appWorktreeDb">
        <div className="settings-row settings-row--stack">
          <div className="settings-row__text">
            <div className="settings-row__label">
              {t("settings.appWorktreeDb.title")}
            </div>
            <div className="settings-row__desc">
              {t("settings.appWorktreeDb.desc")}
            </div>
          </div>
          <div className="rim-btn-row" style={{ alignItems: "center", gap: 8 }}>
            <span
              className={
                "account-badge" +
                (staleCount > 0 ? " account-badge--warn" : " account-badge--ok")
              }
            >
              {t("settings.appWorktreeDb.count", {
                n: String(worktrees.length),
              })}
            </span>
            <button
              type="button"
              className="btn btn--ghost"
              disabled={!!busy}
              onClick={() => void refresh()}
            >
              {busy === "refresh"
                ? t("settings.appWorktreeDb.refreshing")
                : t("settings.appWorktreeDb.refresh")}
            </button>
          </div>
        </div>

        <div className="settings-row settings-row--stack">
          <div className="settings-row__text">
            <div className="settings-row__label">
              {t("settings.appWorktreeDb.path")}
            </div>
            <div className="settings-row__desc">
              {dbPath ||
                (loading
                  ? t("settings.appWorktreeDb.loading")
                  : t("settings.appWorktreeDb.pathUnknown"))}
            </div>
          </div>
          <div className="rim-btn-row">
            <button
              type="button"
              className="btn btn--ghost"
              disabled={!dbPath}
              onClick={() => void onCopyPath()}
            >
              {copied
                ? t("settings.appWorktreeDb.copied")
                : t("settings.appWorktreeDb.copyPath")}
            </button>
            <button
              type="button"
              className="btn btn--ghost"
              disabled={!dbPath}
              onClick={() => void onRevealPath()}
            >
              {t("settings.appWorktreeDb.revealPath")}
            </button>
          </div>
        </div>

        <div className="settings-row settings-row--stack">
          <div className="settings-row__text">
            <div className="settings-row__label">
              {t("settings.appWorktreeDb.list")}
            </div>
            {worktrees.length === 0 ? (
              <div className="settings-row__desc">
                {loading
                  ? t("settings.appWorktreeDb.loading")
                  : t("settings.appWorktreeDb.empty")}
              </div>
            ) : (
              worktrees.map((w) => (
                <div className="settings-row__desc" key={w.id}>
                  <strong>{w.name}</strong>
                  {" · "}
                  {w.branch?.trim() || t("settings.appWorktreeDb.detached")}
                  {" · "}
                  {w.mode === "shared"
                    ? t("settings.appWorktreeDb.modeShared")
                    : t("settings.appWorktreeDb.modeIndependent")}
                  {" · "}
                  {t(statusKey(w.status))}
                  <div className="settings-row__hint" style={{ wordBreak: "break-all" }}>
                    {w.path}
                  </div>
                </div>
              ))
            )}
          </div>
        </div>

        <div className="settings-row settings-row--stack">
          <div className="settings-row__text">
            <div className="settings-row__label">
              {t("settings.appWorktreeDb.cleanup")}
            </div>
            <div className="settings-row__desc">
              {t("settings.appWorktreeDb.cleanupDesc")}
            </div>
          </div>
          <div className="rim-btn-row">
            <button
              type="button"
              className="btn btn--ghost"
              disabled={!!busy || staleCount === 0}
              onClick={() => setConfirmCleanup(true)}
            >
              {busy === "cleanup"
                ? t("settings.appWorktreeDb.cleaning")
                : t("settings.appWorktreeDb.cleanup")}
            </button>
          </div>
        </div>

        {(error || note) && (
          <div className="settings-row settings-row--stack">
            {error ? (
              <div className="settings-row__hint is-danger" role="alert">
                {error}
              </div>
            ) : null}
            {note ? (
              <div className="settings-row__hint" role="status">
                {note}
              </div>
            ) : null}
          </div>
        )}
      </div>

      <GlassModal
        open={confirmCleanup}
        onClose={() => {
          if (busy === "cleanup") return;
          setConfirmCleanup(false);
        }}
        title={t("settings.appWorktreeDb.cleanupConfirmTitle")}
        size="sm"
        closeLabel={t("common.close")}
        footer={
          <>
            <button
              type="button"
              className="btn btn--ghost"
              disabled={busy === "cleanup"}
              onClick={() => setConfirmCleanup(false)}
            >
              {t("common.cancel")}
            </button>
            <button
              type="button"
              className="btn btn--solid"
              disabled={busy === "cleanup"}
              onClick={() => void onCleanup()}
            >
              {busy === "cleanup"
                ? t("settings.appWorktreeDb.cleaning")
                : t("settings.appWorktreeDb.cleanupConfirmAction")}
            </button>
          </>
        }
      >
        <p style={{ margin: 0, whiteSpace: "pre-wrap" }}>
          {t("settings.appWorktreeDb.cleanupConfirmBody", {
            n: String(staleCount),
          })}
        </p>
      </GlassModal>
    </>
  );
}
