/**
 * Type or browse a remote directory on an OpenSSH host.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { GlassModal } from "@/components/GlassModal";
import * as api from "@/lib/api";
import type { Vars } from "@/i18n";

type Props = {
  open: boolean;
  alias: string;
  initialPath?: string;
  t: (k: string, vars?: Vars) => string;
  onClose: () => void;
  onOpen: (path: string) => void;
};

export function SshPathPickerModal({
  open,
  alias,
  initialPath = "",
  t,
  onClose,
  onOpen,
}: Props) {
  const [path, setPath] = useState(initialPath);
  const [listing, setListing] = useState<api.SshListDirResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [browseError, setBrowseError] = useState<string | null>(null);
  const genRef = useRef(0);
  const pathRef = useRef(initialPath);
  pathRef.current = path;

  const browse = useCallback(
    async (next: string) => {
      if (!api.isTauri()) return;
      const gen = ++genRef.current;
      const inputAtStart = pathRef.current;
      setLoading(true);
      setBrowseError(null);
      try {
        const r = await api.sshListDir(alias, next || null);
        if (gen !== genRef.current) return;
        setListing(r);
        // Do not clobber text the user typed while this request was in flight.
        if (r.ok && r.path && pathRef.current === inputAtStart) {
          setPath(r.path);
        }
      } catch (err) {
        if (gen !== genRef.current) return;
        setListing(null);
        setBrowseError(err instanceof Error ? err.message : String(err));
      } finally {
        if (gen === genRef.current) setLoading(false);
      }
    },
    [alias],
  );

  useEffect(() => {
    if (!open) return;
    genRef.current += 1;
    setPath(initialPath);
    setListing(null);
    setBrowseError(null);
    void browse(initialPath);
    return () => {
      genRef.current += 1;
    };
  }, [open, initialPath, browse]);

  const parent =
    path.replace(/\/+$/, "").split("/").slice(0, -1).join("/") || "/";
  const dirs = listing?.ok ? listing.entries.filter((e) => e.isDir) : [];
  const listingFailed = !!listing && !listing.ok;

  return (
    <GlassModal
      open={open}
      onClose={onClose}
      title={t("composer.remote.pathTitle", { alias })}
      size="md"
      wrapBody
      closeLabel={t("common.cancel")}
      footer={
        <>
          <button type="button" className="btn btn--ghost" onClick={onClose}>
            {t("common.cancel")}
          </button>
          <button
            type="button"
            className="btn btn--primary"
            disabled={!path.trim() || loading || !!browseError || listingFailed}
            onClick={() => onOpen(path.trim())}
          >
            {t("composer.remote.open")}
          </button>
        </>
      }
    >
      <div className="settings-row settings-row--stack">
        <input
          className="settings-input"
          value={path}
          placeholder={t("composer.remote.pathPlaceholder")}
          aria-label={t("composer.remote.pathPlaceholder")}
          onChange={(e) => {
            setPath(e.target.value);
            setBrowseError(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              void browse(path.trim());
            }
          }}
        />
        <div className="settings-ssh-host__actions">
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            disabled={loading}
            onClick={() => void browse("")}
          >
            {t("composer.remote.home")}
          </button>
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            disabled={loading || !path || path === "/"}
            onClick={() => void browse(parent)}
          >
            {t("composer.remote.parent")}
          </button>
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            disabled={loading}
            onClick={() => void browse(path.trim())}
          >
            {t("composer.remote.browse")}
          </button>
        </div>
        {browseError ? (
          <div
            className="settings-row__hint is-danger"
            role="alert"
            data-testid="ssh-path-browse-error"
          >
            {t("composer.remote.loadError", { reason: browseError })}
          </div>
        ) : null}
        {listingFailed ? (
          <div className="settings-row__hint is-danger" role="alert">
            {listing.error || t("settings.ssh.unknownHost")}
          </div>
        ) : null}
        {loading ? (
          <div className="settings-row__hint">{t("settings.ssh.loading")}</div>
        ) : !browseError && !listingFailed ? (
          <ul className="ssh-path-list">
            {dirs.map((d) => {
              const next = `${listing?.path?.replace(/\/+$/, "") || ""}/${d.name}`.replace(
                /\/+/g,
                "/",
              );
              return (
                <li key={d.name}>
                  <button
                    type="button"
                    className="ssh-path-list__row"
                    onClick={() => void browse(next)}
                  >
                    {d.name}/
                  </button>
                </li>
              );
            })}
          </ul>
        ) : null}
      </div>
    </GlassModal>
  );
}
