/**
 * Local / SSH computer selector row inside `EnvOverviewBlock`.
 *
 * Keeps the `side.env.local` overview row chrome; clicking it opens a solid
 * in-app menu listing this computer plus `ssh_list_hosts` aliases, with
 * loading / empty / error / desktop-only states and a jump to SSH settings.
 */

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import type { createT } from "@/i18n";
import {
  IconCheck,
  IconChevronDown,
  IconDeviceDesktop,
  IconFolder,
  IconRefresh,
  IconServer,
} from "@/components/icons";
import { buildSettingsHash } from "@/lib/settingsCatalog";
import { useFloatingMenu } from "@/lib/floatingMenu";
import { envComputerNotice, sshHostRows } from "./envComputerModel";
import type { useEnvComputers } from "./useEnvComputers";

export type EnvComputerSelectorProps = {
  tr: ReturnType<typeof createT>;
  computers: ReturnType<typeof useEnvComputers>;
  envPanelRef: RefObject<HTMLDivElement | null>;
  panelActive: boolean;
  activeAlias: string | null;
  projectPath: string | null;
  localLabel: string;
  onCloseEnvPanel: () => void;
  onOpenLocalFiles: () => void;
};

export function EnvComputerSelector({
  tr,
  computers,
  envPanelRef,
  panelActive,
  activeAlias,
  projectPath,
  localLabel,
  onCloseEnvPanel,
  onOpenLocalFiles,
}: EnvComputerSelectorProps) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const roots = useMemo(() => [envPanelRef], [envPanelRef]);
  const cleanAlias = (activeAlias || "").trim();
  const cleanPath = (projectPath || "").trim();
  const isRemote = !!cleanAlias;

  useEffect(() => {
    if (!panelActive) setOpen(false);
  }, [panelActive]);

  useEffect(() => {
    if (!open) return;
    // Capture phase so outer useFloatingMenu bubble listeners never see Escape
    // while the computer menu is open.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [open]);

  const { pos, style: popStyle } = useFloatingMenu({
    open,
    triggerRef,
    panelRef: menuRef,
    roots,
    placement: "down",
    align: "end",
    fitContent: false,
    width: 336,
    minWidth: 260,
    estHeight: 320,
    gap: 4,
    onClose: () => setOpen(false),
    deps: [
      computers.loading,
      computers.list?.hosts.length,
      computers.loadError,
      computers.switchError,
    ],
  });

  const hostRows = sshHostRows(computers.list?.hosts ?? []);
  const notice = computers.desktop ? envComputerNotice(computers.list, hostRows.length) : null;
  const apiError =
    !computers.loading && computers.list?.error && computers.list.error !== "desktop-only"
      ? computers.list.error
      : null;
  const contextLabel = isRemote
    ? tr("sidebar.remoteHost", { alias: cleanAlias })
    : localLabel;
  const contextTitle = isRemote
    ? `${cleanAlias}:${cleanPath}`
    : cleanPath || contextLabel;

  const openLocalFiles = () => {
    setOpen(false);
    onOpenLocalFiles();
  };

  const openSshSettings = () => {
    setOpen(false);
    onCloseEnvPanel();
    if (typeof window !== "undefined") {
      window.location.hash = buildSettingsHash({
        section: "runtime",
        tab: "ssh",
      });
    }
  };

  return (
    <div className="sw-env-computer-row">
      <button
        ref={triggerRef}
        type="button"
        className="sw-env-menu__row"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-busy={computers.switching || undefined}
        data-testid="env-row-local"
        onClick={() => setOpen((v) => !v)}
      >
        <span className="sw-env-menu__icon" aria-hidden>
          {isRemote ? (
            <IconServer size={16} />
          ) : (
            <IconDeviceDesktop size={16} />
          )}
        </span>
        <span className="sw-env-menu__label" title={tr("side.env.local")}>
          {tr("side.env.local")}
        </span>
        <span className="sw-env-menu__right">
          {contextLabel ? (
            <span
              className="sw-env-menu__right-text"
              title={contextTitle}
              data-testid="env-local-name"
            >
              {contextLabel}
            </span>
          ) : null}
          <IconChevronDown size={14} className="sw-env-menu__chev" aria-hidden />
        </span>
      </button>
      {cleanPath ? (
        <button
          type="button"
          className="sw-env-computer-row__files"
          aria-label={tr("side.env.computerOpenFolder")}
          title={tr("side.env.computerOpenFolder")}
          data-testid="env-local-open-files"
          onClick={openLocalFiles}
        >
          <IconFolder size={13} aria-hidden />
        </button>
      ) : null}

      {open &&
        pos &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={menuRef}
            className="sw-env-computer-pop menu-panel context-menu"
            role="menu"
            aria-label={tr("side.env.local")}
            data-testid="env-computer-menu"
            style={popStyle as CSSProperties}
            onMouseDown={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                setOpen(false);
              }
            }}
          >
            <button
              type="button"
              role="menuitem"
              className={"cmm__opt" + (!isRemote ? " is-active" : "")}
              disabled={computers.switching}
              data-testid="env-computer-option-local"
              onClick={() => {
                if (!isRemote) {
                  setOpen(false);
                  return;
                }
                setOpen(false);
                onCloseEnvPanel();
                void computers.chooseLocal();
              }}
            >
              <span className="cmm__opt-icon" aria-hidden>
                <IconDeviceDesktop size={16} />
              </span>
              <span className="cmm__opt-main">
                <span className="cmm__opt-title">
                  {tr("composer.remote.thisComputer")}
                </span>
                <span className="cmm__opt-desc">
                  {tr("side.env.computerLocalHint")}
                </span>
              </span>
              <span className="cmm__opt-check" aria-hidden>
                {!isRemote ? <IconCheck size={16} /> : null}
              </span>
            </button>

            <div className="sw-env-computer-pop__head">
              <span className="cmm__section">{tr("settings.ssh.title")}</span>
              {computers.desktop ? (
                <button
                  type="button"
                  className="sw-env-computer-pop__iconbtn"
                  disabled={computers.loading || computers.switching}
                  aria-label={tr("settings.ssh.refresh")}
                  title={tr("settings.ssh.refresh")}
                  data-testid="env-computer-refresh"
                  onClick={() => computers.retry()}
                >
                  <IconRefresh size={13} aria-hidden />
                </button>
              ) : null}
            </div>

            {!computers.desktop ? (
              <p className="sw-env-computer-pop__hint" data-testid="env-computer-desktop-only">
                {tr("side.env.computerHostOnly")}
              </p>
            ) : null}

            {computers.desktop && computers.loading && hostRows.length === 0 ? (
              <p
                className="sw-env-computer-pop__hint"
                role="status"
                aria-busy="true"
                data-testid="env-computer-loading"
              >
                {tr("settings.ssh.loading")}
              </p>
            ) : null}

            {computers.desktop && computers.loadError ? (
              <div className="sw-env-computer-pop__errorbox" role="alert" data-testid="env-computer-error">
                <p className="sw-env-computer-pop__hint is-danger">
                  {tr("side.env.computerLoadError", { reason: computers.loadError })}
                </p>
                <button
                  type="button"
                  className="btn btn--ghost btn--sm"
                  data-testid="env-computer-retry"
                  onClick={() => computers.retry()}
                >
                  {tr("ui.errorBoundary.retry")}
                </button>
              </div>
            ) : null}

            {apiError ? (
              <p className="sw-env-computer-pop__hint is-danger" role="alert" data-testid="env-computer-api-error">
                {apiError}
              </p>
            ) : null}

            {computers.desktop && !computers.loadError && notice ? (
              <div className="sw-env-computer-pop__emptybox" data-testid="env-computer-empty">
                <p className="sw-env-computer-pop__hint">
                  {notice.kind === "sshMissing"
                    ? tr("settings.ssh.sshBinaryMissing")
                    : notice.kind === "configMissing"
                      ? tr("settings.ssh.configMissing", { path: notice.path })
                      : tr("settings.ssh.noHosts")}
                </p>
                <button
                  type="button"
                  className="sw-env-computer-pop__linkbtn"
                  data-testid="env-computer-open-ssh-settings"
                  onClick={openSshSettings}
                >
                  {tr("settings.ssh.title")}
                </button>
              </div>
            ) : null}

            {computers.desktop
              ? hostRows.map(({ host, meta }) => {
                  const isHostActive = isRemote && host.alias === cleanAlias;
                  return (
                    <button
                      key={host.alias}
                      type="button"
                      role="menuitem"
                      className={"cmm__opt" + (isHostActive ? " is-active" : "")}
                      disabled={computers.switching}
                      data-testid={`env-computer-option-ssh-${host.alias}`}
                      onClick={() => {
                        setOpen(false);
                        onCloseEnvPanel();
                        computers.chooseSshHost(host.alias);
                      }}
                    >
                      <span className="cmm__opt-icon" aria-hidden>
                        <IconServer size={16} />
                      </span>
                      <span className="cmm__opt-main">
                        <span className="cmm__opt-title">{host.alias}</span>
                        {meta ? <span className="cmm__opt-desc">{meta}</span> : null}
                      </span>
                      <span className="cmm__opt-check" aria-hidden>
                        {isHostActive ? <IconCheck size={16} /> : null}
                      </span>
                    </button>
                  );
                })
              : null}

            {computers.switching ? (
              <p className="sw-env-computer-pop__hint" role="status" data-testid="env-computer-switching">
                {tr("side.env.computerSwitching")}
              </p>
            ) : null}
            {computers.switchError ? (
              <p className="sw-env-computer-pop__hint is-danger" role="alert" data-testid="env-computer-switch-error">
                {computers.switchError}
              </p>
            ) : null}

            {computers.desktop && !notice && !computers.loadError ? (
              <button
                type="button"
                role="menuitem"
                className="sw-env-computer-pop__settings"
                data-testid="env-computer-settings-link"
                onClick={openSshSettings}
              >
                <span>{tr("side.env.computerManageHosts")}</span>
              </button>
            ) : null}
          </div>,
          document.body,
        )}
    </div>
  );
}
