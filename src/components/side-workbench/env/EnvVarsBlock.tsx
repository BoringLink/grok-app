/**
 * Agent runtime environment variables block: add, reveal, apply and remove
 * key/value pairs injected into this chat's agent runtime. Values are secrets:
 * masked by default, never logged.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createT, type Locale } from "@/i18n";
import { IconEye, IconPlus, IconTrash } from "@/components/icons";
import * as api from "@/lib/api";
import {
  sessionEnvCount,
  validateSessionEnvVars,
  type SessionEnvValidationError,
  type SessionEnvVar,
} from "@/lib/sessionEnv";
import { EnvBlock } from "./EnvBlock";

export type EnvVarsBlockProps = {
  locale: Locale | string;
  active: boolean;
  sessionId?: string | null;
  /** Project runs over SSH — local env cannot be injected into the remote agent. */
  remote?: boolean;
  /** Saved variable count for the chrome active-env indicator. */
  onCountChange?: (count: number) => void;
};

type DraftRow = {
  id: string;
  key: string;
  value: string;
  reveal: boolean;
};

function toDraft(vars: readonly SessionEnvVar[]): DraftRow[] {
  return vars.map((v, i) => ({
    id: `saved:${i}:${v.key}`,
    key: v.key,
    value: v.value,
    reveal: false,
  }));
}

export function EnvVarsBlock({
  locale,
  active,
  sessionId = null,
  remote = false,
  onCountChange,
}: EnvVarsBlockProps) {
  const tr = useMemo(() => createT(locale as Locale), [locale]);
  const sid = (sessionId || "").trim();
  const [rows, setRows] = useState<DraftRow[]>([]);
  /** Chat that owns `rows`; render nothing for a different active chat. */
  const [rowsSid, setRowsSid] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const genRef = useRef(0);
  const rowSeq = useRef(0);
  const loadedSidRef = useRef<string | null>(null);
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;
  const editSeqRef = useRef(0);
  const sidRef = useRef(sid);
  sidRef.current = sid;

  useEffect(() => {
    const gen = ++genRef.current;
    if (!sid || remote) {
      loadedSidRef.current = null;
      setRows([]);
      setRowsSid(null);
      setDirty(false);
      setLoading(false);
      setError(null);
      setNotice(null);
      onCountChange?.(0);
      return;
    }
    if (!active) {
      // Parked/hidden: drop another chat's rows (including revealed values)
      // before the next unpark can paint them.
      if (loadedSidRef.current !== sid) {
        setRows([]);
        setRowsSid(null);
        setDirty(false);
        setLoading(false);
        setError(null);
        setNotice(null);
      }
      return;
    }
    // Same chat reopened while a draft is unsaved: keep the draft.
    if (loadedSidRef.current === sid && dirtyRef.current) return;
    if (loadedSidRef.current !== sid) {
      // Never flash the previous chat's secret values into this chat.
      setRows([]);
      setRowsSid(null);
      setDirty(false);
      setLoading(false);
    }
    let cancelled = false;
    const editAtLoad = editSeqRef.current;
    setError(null);
    setNotice(null);
    loadedSidRef.current = sid;
    if (!api.isTauri()) {
      setRows([]);
      setRowsSid(sid);
      setDirty(false);
      setLoading(false);
      onCountChange?.(0);
      return;
    }
    setLoading(true);
    void api
      .sessionEnvGet(sid)
      .then((view) => {
        if (cancelled || gen !== genRef.current) return;
        // The user edited while the initial fetch was in flight: keep their
        // draft instead of replacing it with the older host snapshot.
        if (editSeqRef.current !== editAtLoad) {
          setLoading(false);
          return;
        }
        const vars = Array.isArray(view?.vars) ? view.vars : [];
        setRows(toDraft(vars));
        setRowsSid(sid);
        setDirty(false);
        setLoading(false);
        onCountChange?.(sessionEnvCount(vars));
      })
      .catch((e) => {
        if (cancelled || gen !== genRef.current) return;
        if (editSeqRef.current !== editAtLoad) {
          setLoading(false);
          return;
        }
        setRows([]);
        setRowsSid(sid);
        setDirty(false);
        setLoading(false);
        onCountChange?.(0);
        setError(
          tr("side.env.varsError", {
            reason: e instanceof Error ? e.message : String(e),
          }),
        );
      });
    return () => {
      cancelled = true;
    };
  }, [active, remote, sid, tr]);

  const formatValidationError = useCallback(
    (err: SessionEnvValidationError): string => {
      switch (err.reason) {
        case "too_many":
          return tr("side.env.varsErrTooMany", { max: String(err.max) });
        case "invalid_key":
          return tr("side.env.varsErrKey", { key: err.key || "?" });
        case "duplicate_key":
          return tr("side.env.varsErrDuplicate", { key: err.key || "?" });
        case "reserved_key":
          return tr("side.env.varsErrReserved", { key: err.key || "?" });
        case "value_too_long":
        case "nul_value":
          return tr("side.env.varsErrValue", { key: err.key || "?" });
        case "total_too_large":
          return tr("side.env.varsErrTotal", { max: String(err.max) });
      }
    },
    [tr],
  );

  const updateRow = useCallback(
    (id: string, patch: Partial<Pick<DraftRow, "key" | "value" | "reveal">>) => {
      const editing = "key" in patch || "value" in patch;
      setRows((prev) =>
        prev.map((row) => (row.id === id ? { ...row, ...patch } : row)),
      );
      if (!editing) return;
      editSeqRef.current += 1;
      setDirty(true);
      setNotice(null);
      setError(null);
    },
    [],
  );

  const removeRow = useCallback((id: string) => {
    editSeqRef.current += 1;
    setRows((prev) => prev.filter((row) => row.id !== id));
    setDirty(true);
    setNotice(null);
    setError(null);
  }, []);

  const addRow = useCallback(() => {
    if (loading || rowsSid !== sid) return;
    editSeqRef.current += 1;
    rowSeq.current += 1;
    setRows((prev) => [
      ...prev,
      { id: `new:${rowSeq.current}`, key: "", value: "", reveal: false },
    ]);
    setDirty(true);
    setNotice(null);
    setError(null);
  }, [loading, rowsSid, sid]);

  const save = useCallback(async () => {
    if (!sid || saving || loading || rowsSid !== sid) return;
    const validated = validateSessionEnvVars(
      rows.map(({ key, value }) => ({ key, value })),
    );
    if (!validated.ok) {
      setError(formatValidationError(validated.error));
      return;
    }
    if (!api.isTauri()) {
      setError(tr("side.env.varsHostOnly"));
      return;
    }
    const genAtSave = genRef.current;
    const editAtSave = editSeqRef.current;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.sessionEnvSet(sid, validated.vars);
      // Chat switched while the host call was in flight: never show chat A's
      // values in chat B's editor.
      if (sidRef.current !== sid || genRef.current !== genAtSave) return;
      const savedVars = Array.isArray(res?.vars) ? res.vars : validated.vars;
      onCountChange?.(sessionEnvCount(savedVars));
      if (editSeqRef.current !== editAtSave) {
        // The user edited while saving; keep their newer draft (still dirty).
        setNotice(null);
        return;
      }
      setRows(toDraft(savedVars));
      setDirty(false);
      setNotice(
        res?.agentRestart === "requested"
          ? tr("side.env.varsSavedRestart")
          : tr("side.env.varsSaved"),
      );
    } catch (e) {
      if (sidRef.current !== sid || genRef.current !== genAtSave) return;
      setError(
        tr("side.env.varsError", {
          reason: e instanceof Error ? e.message : String(e),
        }),
      );
    } finally {
      setSaving(false);
    }
  }, [formatValidationError, loading, onCountChange, rows, rowsSid, saving, sid, tr]);

  // Render only rows loaded for the current chat (no cross-chat secret flash).
  const visibleRows = rowsSid === sid ? rows : [];
  const filledCount = visibleRows.filter((r) => r.key.trim()).length;

  return (
    <EnvBlock
      title={tr("side.env.varsTitle")}
      testId="env-block-vars"
      className="sw-env-block--vars"
      action={
        filledCount > 0 ? (
          <span className="sw-env-count" data-testid="env-vars-count">
            {filledCount}
          </span>
        ) : null
      }
    >
      {remote ? (
        <p className="sw-env-hint" data-testid="env-vars-remote">
          {tr("side.env.varsLocalOnly")}
        </p>
      ) : !api.isTauri() ? (
        <p className="sw-env-hint" data-testid="env-vars-host-only">
          {tr("side.env.varsHostOnly")}
        </p>
      ) : !sid ? (
        <p className="sw-env-hint" data-testid="env-vars-need-session">
          {tr("side.env.varsNeedSession")}
        </p>
      ) : (
        <>
          <p className="sw-env-hint sw-env-vars__hint">{tr("side.env.varsHint")}</p>
          {visibleRows.length > 0 ? (
            <div className="sw-env-vars__list">
              {visibleRows.map((row, index) => (
                <div
                  key={row.id}
                  className="sw-env-varrow"
                  data-testid={`env-var-row-${index}`}
                >
                  <input
                    className="sw-env-input sw-env-input--key"
                    value={row.key}
                    placeholder={tr("side.env.varsKeyPlaceholder")}
                    aria-label={`${tr("side.env.varsName")} ${index + 1}`}
                    spellCheck={false}
                    autoCapitalize="off"
                    autoComplete="off"
                    data-testid={`env-var-key-${index}`}
                    onChange={(e) => updateRow(row.id, { key: e.target.value })}
                  />
                  <input
                    className="sw-env-input sw-env-input--value"
                    type={row.reveal ? "text" : "password"}
                    value={row.value}
                    placeholder={tr("side.env.varsValuePlaceholder")}
                    aria-label={`${tr("side.env.varsValue")} ${index + 1}`}
                    spellCheck={false}
                    autoCapitalize="off"
                    autoComplete="off"
                    data-testid={`env-var-value-${index}`}
                    onChange={(e) =>
                      updateRow(row.id, { value: e.target.value })
                    }
                  />
                  <button
                    type="button"
                    className={
                      "sw-env-iconbtn" + (row.reveal ? " is-on" : "")
                    }
                    aria-label={
                      row.reveal
                        ? tr("side.env.varsHide")
                        : tr("side.env.varsShow")
                    }
                    aria-pressed={row.reveal}
                    title={
                      row.reveal
                        ? tr("side.env.varsHide")
                        : tr("side.env.varsShow")
                    }
                    data-testid={`env-var-reveal-${index}`}
                    onClick={() =>
                      updateRow(row.id, { reveal: !row.reveal })
                    }
                  >
                    <IconEye size={14} aria-hidden />
                  </button>
                  <button
                    type="button"
                    className="sw-env-iconbtn sw-env-iconbtn--danger"
                    aria-label={tr("side.env.varsRemove")}
                    title={tr("side.env.varsRemove")}
                    data-testid={`env-var-remove-${index}`}
                    onClick={() => removeRow(row.id)}
                  >
                    <IconTrash size={14} aria-hidden />
                  </button>
                </div>
              ))}
            </div>
          ) : loading ? null : (
            <p className="sw-env-empty" data-testid="env-vars-empty">
              {tr("side.env.varsEmpty")}
            </p>
          )}
          {error ? (
            <p className="sw-env-error" role="alert" data-testid="env-vars-error">
              {error}
            </p>
          ) : null}
          {notice && !error ? (
            <p className="sw-env-notice" role="status" data-testid="env-vars-notice">
              {notice}
            </p>
          ) : null}
          <div className="sw-env-vars__foot">
            <button
              type="button"
              className="sw-env-addbtn"
              disabled={loading || rowsSid !== sid}
              data-testid="env-var-add"
              onClick={addRow}
            >
              <IconPlus size={13} aria-hidden />
              <span>{tr("side.env.varsAdd")}</span>
            </button>
            <button
              type="button"
              className="btn btn--solid btn--sm sw-env-save"
              disabled={saving || loading || !dirty || rowsSid !== sid}
              data-testid="env-vars-save"
              onClick={() => {
                void save();
              }}
            >
              {saving ? tr("side.env.varsSaving") : tr("side.env.varsApply")}
            </button>
          </div>
        </>
      )}
    </EnvBlock>
  );
}
