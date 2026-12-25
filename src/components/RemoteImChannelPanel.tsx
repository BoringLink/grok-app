/**
 * Per-channel bind form (schema-driven) + ACL + project scope + Doctor + danger.
 * All controls use app chrome — Select / ui-check / ext-switch / settings-seg.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createT, resolveLocale, type MessageKey } from "@/i18n";
import type {
  AclConfig,
  ChannelInstance,
  PresenterMode,
  ProjectScope,
  RemoteChannelId,
  TrustedProject,
} from "@/lib/remoteIm";
import {
  applySaveInstance,
  advancedPanelFields,
  channelHasDeepHealth,
  classifyChannelHealth,
  sanitizeChannelError,
  credentialsRefFor,
  defaultAcl,
  getChannelSchema,
  isSecretControl,
  normalizePresenter,
  parseIdSecretPair,
  primaryBindFields,
  remoteImSecretsPut,
  secretFormValue,
  secretPlaceholderWhenStored,
  toggleSecretReveal,
  validateBindFields,
} from "@/lib/remoteIm";
import type { TestConnectionResult } from "@/lib/remoteIm/bridgeClient";
import {
  remoteImScanBegin,
  remoteImScanPoll,
  remoteImSaveInstance,
} from "@/lib/remoteIm/bridgeClient";
import {
  RimBadge,
  RimCheck,
  RimChoiceRow,
  RimSecretField,
  RimStatusDot,
  RimSwitch,
} from "@/components/remoteIm/RimControls";
import { IconDoctor, IconPlus } from "@/components/icons";
import { Select } from "@/components/Select";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import { useLocalQrCode } from "@/hooks/useLocalQrCode";

export interface RemoteImChannelPanelProps {
  locale: string;
  channelId: RemoteChannelId;
  instance: ChannelInstance;
  instances: ChannelInstance[];
  trustedProjects: TrustedProject[];
  busy: string | null;
  /** Bridge running/listening — for health classification */
  bridgeRunning?: boolean;
  /** This instance appears in bridge.connectedChannels */
  bridgeLinked?: boolean;
  onSave: (inst: ChannelInstance) => void | Promise<void>;
  onTest: (
    channel: RemoteChannelId,
    instanceId: string,
    hasCredentials: boolean,
    draft?: {
      credentials?: Record<string, string>;
      options?: Record<string, unknown>;
      acl?: Record<string, unknown>;
    },
  ) => Promise<TestConnectionResult>;
  onRequestDelete: (instanceId: string) => void;
  onSelectInstance: (instanceId: string) => void;
  onAddInstance: () => void;
}

type BindTab = "scan" | "paste";

export function RemoteImChannelPanel({
  locale,
  channelId,
  instance,
  instances,
  trustedProjects,
  busy,
  bridgeRunning = false,
  bridgeLinked = false,
  onSave,
  onTest,
  onRequestDelete,
  onSelectInstance,
  onAddInstance,
}: RemoteImChannelPanelProps) {
  const tr = useMemo(() => createT(resolveLocale(locale)), [locale]);
  const t = useCallback(
    (k: string, vars?: Record<string, string | number>) =>
      tr(k as MessageKey, vars),
    [tr],
  );

  const schema = getChannelSchema(channelId);
  const [bindTab, setBindTab] = useState<BindTab>("paste");
  const [values, setValues] = useState<Record<string, unknown>>(() => ({
    ...instance.options,
  }));
  const [secrets, setSecrets] = useState<Record<string, string>>({});
  const [showSecret, setShowSecret] = useState<Record<string, boolean>>({});
  const [acl, setAcl] = useState<AclConfig>(instance.acl ?? defaultAcl());
  const [projectScopeMode, setProjectScopeMode] = useState<
    "all_trusted" | "whitelist"
  >(
    typeof instance.projectScope === "object" && instance.projectScope
      ? "whitelist"
      : "all_trusted",
  );
  const [whitelist, setWhitelist] = useState<string[]>(
    typeof instance.projectScope === "object"
      ? instance.projectScope.allow
      : [],
  );
  const [presenter, setPresenter] = useState<PresenterMode>(
    normalizePresenter(instance.presenter),
  );
  const [name, setName] = useState(instance.name);
  const [formError, setFormError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<TestConnectionResult | null>(
    null,
  );
  const [savedFlash, setSavedFlash] = useState(false);
  const [pairPaste, setPairPaste] = useState("");
  const [pairPasteRevealed, setPairPasteRevealed] = useState(false);
  const [doctorOpen, setDoctorOpen] = useState(false);
  const [scanPhase, setScanPhase] = useState<"idle" | "waiting" | "done">(
    "idle",
  );
  const [scanUri, setScanUri] = useState<string | null>(null);
  const scanQr = useLocalQrCode(scanUri);
  const [scanDeviceCode, setScanDeviceCode] = useState<string | null>(null);
  const [scanError, setScanError] = useState<string | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [doctorCopied, setDoctorCopied] = useState(false);

  useEffect(() => {
    setValues({ ...instance.options });
    setSecrets({});
    setAcl(instance.acl ?? defaultAcl());
    setProjectScopeMode(
      typeof instance.projectScope === "object" ? "whitelist" : "all_trusted",
    );
    setWhitelist(
      typeof instance.projectScope === "object"
        ? instance.projectScope.allow
        : [],
    );
    setPresenter(normalizePresenter(instance.presenter));
    setName(instance.name);
    setFormError(null);
    setTestResult(null);
    setBindTab("paste");
    setScanPhase("idle");
    setScanUri(null);
    setScanDeviceCode(null);
    setScanError(null);
    setAdvancedOpen(false);
    setShowSecret({});
    setPairPaste("");
    setPairPasteRevealed(false);
  }, [instance.id, instance, channelId]);

  /**
   * Save + connect. Optional overrides used by scan success (auto-save)
   * so we don't wait for React state to flush.
   */
  const performSave = useCallback(
    async (override?: {
      values?: Record<string, unknown>;
      secrets?: Record<string, string>;
      /** Keep secret fields visible in paste form after save (scan fill-back) */
      keepSecretsVisible?: boolean;
    }): Promise<boolean> => {
      const sch = getChannelSchema(channelId);
      if (!sch) return false;

      setFormError(null);
      const nextValues = { ...values, ...override?.values };
      const nextSecrets = { ...secrets, ...override?.secrets };

      const merged: Record<string, unknown> = { ...nextValues };
      for (const [k, v] of Object.entries(nextSecrets)) {
        if (v) merged[k] = v;
      }
      const filled = new Set(
        Object.entries(nextSecrets)
          .filter(([, v]) => v.trim().length > 0)
          .map(([k]) => k),
      );
      const v = validateBindFields(sch, merged, {
        hasCredentials: instance.hasCredentials,
        secretKeysFilled: filled,
        savedValues: instance.options,
      });
      if (!v.ok) {
        setFormError(
          t("settings.remoteIm.err.missingFields", {
            fields: v.missing.join(", "),
          }),
        );
        return false;
      }

      const scope: ProjectScope =
        projectScopeMode === "all_trusted"
          ? "all_trusted"
          : { allow: whitelist.filter(Boolean) };

      const options: Record<string, unknown> = {};
      for (const f of sch.fields) {
        if (f.secret) continue;
        if (merged[f.key] !== undefined) options[f.key] = merged[f.key];
      }

      const secretPayload: Record<string, string> = {};
      for (const f of sch.fields) {
        if (!f.secret) continue;
        const s = nextSecrets[f.key];
        if (s && s.trim()) secretPayload[f.key] = s.trim();
      }
      for (const [k, val] of Object.entries(nextSecrets)) {
        if (val.trim()) secretPayload[k] = val.trim();
      }

      const hasNewSecrets = Object.keys(secretPayload).length > 0;
      const hasCredentials = instance.hasCredentials || hasNewSecrets;
      if (!hasCredentials) {
        setFormError(t("settings.remoteIm.err.needSecrets"));
        return false;
      }

      const ref = credentialsRefFor(channelId, instance.id);
      if (hasNewSecrets) {
        await remoteImSecretsPut({
          credentialsRef: ref,
          channel: channelId,
          instanceId: instance.id,
          secrets: secretPayload,
        });
      }

      if (acl.allowFrom != null) {
        options.allow_from = acl.allowFrom;
      }

      // Fail-closed: empty allow list cannot enable (security default).
      const allowRaw = String(acl.allowFrom ?? "").trim();
      if (!allowRaw) {
        setFormError(t("settings.remoteIm.err.allowFromRequired"));
        return false;
      }

      // §3.2 / §6.1: group_reply_all is inverse of require @mention (ACL control).
      options.group_reply_all = !acl.requireMention;
      options.require_mention = acl.requireMention;

      const nextAcl: AclConfig = {
        ...acl,
        shareSessionInChannel:
          !!options.share_session_in_channel || acl.shareSessionInChannel,
      };

      const presenterToSave = normalizePresenter(presenter);
      const saved = applySaveInstance({
        channel: channelId,
        instanceId: instance.id,
        name: name.trim() || "default",
        options,
        acl: nextAcl,
        projectScope: scope,
        presenter: presenterToSave,
        enabled: true,
        hasCredentials: true,
        existing: instance,
      });
      saved.status = "configured";

      const hostSaved = await remoteImSaveInstance({
        instance: saved,
        secrets: secretPayload,
        connectAfterSave: true,
      });
      await onSave(hostSaved ?? saved);

      // Sync local form to complete record; keep secrets visible after scan
      setValues((prev) => ({ ...prev, ...nextValues }));
      if (override?.keepSecretsVisible) {
        setSecrets(secretPayload);
      } else {
        setSecrets({});
      }
      setSavedFlash(true);
      window.setTimeout(() => setSavedFlash(false), 2000);
      return true;
    },
    [
      values,
      secrets,
      instance,
      projectScopeMode,
      whitelist,
      channelId,
      acl,
      name,
      presenter,
      onSave,
      t,
    ],
  );

  const performSaveRef = useRef(performSave);
  performSaveRef.current = performSave;

  // Poll Feishu/Lark registration → fill paste form → auto save & connect
  useEffect(() => {
    if (scanPhase !== "waiting" || !scanDeviceCode) return;
    let cancelled = false;
    const tick = async () => {
      const r = await remoteImScanPoll(channelId, scanDeviceCode);
      if (cancelled || !r) return;
      if (r.status === "completed" && r.appId && r.appSecret) {
        const fillValues = {
          app_id: r.appId,
          domain:
            r.platform === "lark" ? "open.larksuite.com" : "open.feishu.cn",
        };
        const fillSecrets: Record<string, string> = {
          app_secret: r.appSecret,
        };
        setValues((prev) => ({ ...prev, ...fillValues }));
        setSecrets((prev) => ({ ...prev, ...fillSecrets }));
        setBindTab("paste");
        setScanPhase("done");
        setScanError(null);
        setScanDeviceCode(null);
        const ok = await performSaveRef.current({
          values: fillValues,
          secrets: fillSecrets,
          keepSecretsVisible: true,
        });
        if (!ok && !cancelled) {
          setFormError(t("settings.remoteIm.scan.autoSaveFailed"));
        }
        return;
      }
      if (r.status === "scanned" || r.status === "scaned") {
        return;
      }
      if (
        r.status === "denied" ||
        r.status === "expired" ||
        r.status === "error"
      ) {
        setScanError(r.error || r.status);
        setScanPhase("idle");
      }
    };
    const id = window.setInterval(() => void tick(), 4000);
    void tick();
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [scanPhase, scanDeviceCode, channelId, t]);

  const health = useMemo(() => {
    const filled = new Set(
      Object.entries(secrets)
        .filter(([, v]) => v.trim().length > 0)
        .map(([k]) => k),
    );
    return classifyChannelHealth({
      instance,
      bridgeRunning,
      bridgeLinked,
      secretKeysFilled: filled,
      draftOptions: values,
      draftSecrets: secrets,
    });
  }, [instance, bridgeRunning, bridgeLinked, secrets, values, channelId]);

  if (!schema) {
    return (
      <div className="rim-panel__empty">
        {t("settings.remoteIm.unknownChannel")}
      </div>
    );
  }

  const setValue = (key: string, v: unknown) => {
    setValues((prev) => ({ ...prev, [key]: v }));
  };
  const setSecret = (key: string, v: string) => {
    setSecrets((prev) => ({ ...prev, [key]: v }));
  };

  const handlePairPaste = () => {
    const parsed = parseIdSecretPair(pairPaste);
    if (!parsed) {
      setFormError(t("settings.remoteIm.err.pairPaste"));
      return;
    }
    setValue("app_id", parsed.app_id);
    setSecret("app_secret", parsed.app_secret);
    setFormError(null);
  };

  const handleSave = async () => {
    await performSave();
  };

  const handleTest = async () => {
    setTestResult(null);
    const draftSecrets: Record<string, string> = {};
    for (const [k, v] of Object.entries(secrets)) {
      if (v && v.trim()) draftSecrets[k] = v.trim();
    }
    const has =
      instance.hasCredentials || Object.keys(draftSecrets).length > 0;
    const r = await onTest(channelId, instance.id, has, {
      credentials: draftSecrets,
      options: values,
      acl: acl as unknown as Record<string, unknown>,
    });
    setTestResult(r);
  };

  const bindFields = primaryBindFields(schema, values);
  const advancedFields = advancedPanelFields(schema, values);

  const startRealScan = async () => {
    setScanError(null);
    setScanPhase("waiting");
    setScanUri(null);
    setScanDeviceCode(null);
    try {
      const begin = await remoteImScanBegin(channelId);
      if (!begin) {
        setScanError(t("settings.remoteIm.scan.needHost"));
        setScanPhase("idle");
        return;
      }
      setScanUri(begin.verificationUri);
      setScanDeviceCode(begin.deviceCode);
    } catch (e) {
      setScanError(String(e));
      setScanPhase("idle");
    }
  };

  const statusTone = health.badgeTone;
  const statusLabel = t(health.statusKey);

  const renderField = (f: (typeof schema.fields)[0]) => {
    const isSecret = isSecretControl({
      secret: f.secret,
      control: f.control,
    });
    const val = isSecret
      ? secretFormValue(f.key, secrets)
      : (values[f.key] ?? f.defaultValue ?? "");

    if (f.control === "toggle") {
      const on = !!val;
      return (
        <div key={f.key} className="settings-row">
          <div className="settings-row__text">
            <div className="settings-row__label">{t(f.labelKey)}</div>
            {f.helpKey ? (
              <div className="settings-row__desc">{t(f.helpKey)}</div>
            ) : null}
          </div>
          <RimSwitch
            checked={on}
            label={t(f.labelKey)}
            onChange={(next) => setValue(f.key, next)}
          />
        </div>
      );
    }

    if (f.control === "checkbox") {
      const on = !!val;
      return (
        <div key={f.key} className="settings-row">
          <div className="settings-row__text">
            <div className="settings-row__label">{t(f.labelKey)}</div>
            {f.helpKey ? (
              <div className="settings-row__desc">{t(f.helpKey)}</div>
            ) : null}
          </div>
          <RimCheck
            checked={on}
            ariaLabel={t(f.labelKey)}
            onChange={(next) => setValue(f.key, next)}
          />
        </div>
      );
    }

    if (f.control === "select" && f.choices) {
      return (
        <div key={f.key} className="settings-row settings-row--stack">
          <div className="settings-row__text">
            <div className="settings-row__label">{t(f.labelKey)}</div>
            {f.helpKey ? (
              <div className="settings-row__desc">{t(f.helpKey)}</div>
            ) : null}
          </div>
          <Select
            className="rim-select"
            value={String(val ?? f.defaultValue ?? "")}
            aria-label={t(f.labelKey)}
            onChange={(v) => setValue(f.key, v)}
            options={f.choices.map((c) => ({
              value: c.value,
              label: t(c.labelKey),
            }))}
          />
        </div>
      );
    }

    if (f.control === "radio" && f.choices) {
      return (
        <div key={f.key} className="settings-row settings-row--stack">
          <div className="settings-row__text">
            <div className="settings-row__label">{t(f.labelKey)}</div>
            {f.helpKey ? (
              <div className="settings-row__desc">{t(f.helpKey)}</div>
            ) : null}
          </div>
          <RimChoiceRow
            value={String(val ?? f.defaultValue ?? "")}
            onChange={(v) => setValue(f.key, v)}
            options={f.choices.map((c) => ({
              value: c.value,
              label: t(c.labelKey),
            }))}
          />
        </div>
      );
    }

    if (isSecret) {
      const formVal = secretFormValue(f.key, secrets);
      return (
        <div key={f.key} className="settings-row settings-row--stack">
          <div className="settings-row__text">
            <div className="settings-row__label">
              {t(f.labelKey)}
              {f.required ? (
                <span className="rim-required" aria-hidden>
                  *
                </span>
              ) : null}
            </div>
            {f.helpKey ? (
              <div className="settings-row__desc">{t(f.helpKey)}</div>
            ) : null}
          </div>
          <RimSecretField
            value={formVal}
            revealed={!!showSecret[f.key]}
            onToggleReveal={() =>
              setShowSecret((s) => toggleSecretReveal(s, f.key))
            }
            onChange={(next) => setSecret(f.key, next)}
            ariaLabel={t(f.labelKey)}
            showLabel={t("settings.remoteIm.showSecret")}
            hideLabel={t("settings.remoteIm.hideSecret")}
            placeholder={
              secretPlaceholderWhenStored(
                instance.hasCredentials,
                formVal,
                t("settings.remoteIm.secretPlaceholder"),
              ) ??
              (f.placeholderKey ? t(f.placeholderKey) : undefined)
            }
          />
        </div>
      );
    }

    return (
      <div key={f.key} className="settings-row settings-row--stack">
        <div className="settings-row__text">
          <div className="settings-row__label">
            {t(f.labelKey)}
            {f.required ? (
              <span className="rim-required" aria-hidden>
                *
              </span>
            ) : null}
          </div>
          {f.helpKey ? (
            <div className="settings-row__desc">{t(f.helpKey)}</div>
          ) : null}
        </div>
        <input
          className="settings-input"
          type={f.control === "number" ? "number" : "text"}
          autoComplete="off"
          spellCheck={false}
          placeholder={f.placeholderKey ? t(f.placeholderKey) : undefined}
          value={String(val ?? "")}
          onChange={(e) => {
            setValue(
              f.key,
              f.control === "number"
                ? Number(e.target.value)
                : e.target.value,
            );
          }}
        />
      </div>
    );
  };

  const instanceOptions = (instances.length ? instances : [instance]).map(
    (i) => ({
      value: i.id,
      label: i.name || i.id,
    }),
  );

  return (
    <div className="rim-channel" data-channel={channelId}>
      <header className="rim-panel__header">
        <div className="rim-panel__header-text">
          <h2 className="rim-panel__title">{t(schema.nameKey)}</h2>
          <p className="rim-panel__lead">{t(schema.connectionKey)}</p>
        </div>
        <RimBadge tone={statusTone}>
          <span className="rim-badge__inner">
            <RimStatusDot tone={health.tone} />
            {statusLabel}
          </span>
        </RimBadge>
      </header>

      {channelHasDeepHealth(channelId) ? (
        <div
          className={
            "rim-health" +
            (health.badgeTone === "err"
              ? " rim-health--err"
              : health.badgeTone === "ok"
                ? " rim-health--ok"
                : health.badgeTone === "warn"
                  ? " rim-health--warn"
                  : "")
          }
          data-rim-health={channelId}
        >
          <div className="rim-health__head">
            <span className="rim-health__title">
              {t("settings.remoteIm.health.title")}
            </span>
            <span className="rim-health__transport">
              {t(health.transportKey)}
              {health.modeLabel ? (
                <span className="rim-health__mode"> · {health.modeLabel}</span>
              ) : null}
            </span>
          </div>
          <ul className="rim-health__facts">
            <li>
              <span className="rim-health__k">
                {t("settings.remoteIm.health.credentials")}
              </span>
              <span className="rim-health__v">
                {health.hasCredentials
                  ? t("settings.remoteIm.health.credentialsSaved")
                  : t("settings.remoteIm.health.credentialsMissing")}
              </span>
            </li>
            <li>
              <span className="rim-health__k">
                {t("settings.remoteIm.health.bridge")}
              </span>
              <span className="rim-health__v">
                {!bridgeRunning
                  ? t("settings.remoteIm.health.bridgeStopped")
                  : health.bridgeLinked
                    ? t("settings.remoteIm.health.bridgeLinked")
                    : t("settings.remoteIm.health.bridgeNotLinked")}
              </span>
            </li>
            {health.openAcl && health.hasCredentials ? (
              <li>
                <span className="rim-health__k">
                  {t("settings.remoteIm.health.acl")}
                </span>
                <span className="rim-health__v rim-health__v--warn">
                  {t("settings.remoteIm.health.aclOpen")}
                </span>
              </li>
            ) : null}
          </ul>
          {health.lastError ? (
            <div className="rim-health__error" role="status">
              <code>{health.lastError}</code>
            </div>
          ) : null}
          {health.hintKeys.length > 0 ? (
            <ul className="rim-health__hints">
              {health.hintKeys.map((k) => (
                <li key={k}>{t(k)}</li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}

      <div className="settings-card rim-instance-card">
        <div className="settings-row settings-row--stack">
          <div className="settings-row__label">
            {t("settings.remoteIm.instance")}
          </div>
          <div className="rim-instance-bar">
            <Select
              className="rim-select"
              value={instance.id}
              aria-label={t("settings.remoteIm.instance")}
              options={instanceOptions}
              onChange={onSelectInstance}
            />
            <input
              className="settings-input rim-instance-bar__name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t("settings.remoteIm.instanceName")}
            />
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              onClick={onAddInstance}
            >
              <IconPlus size={14} />
              {t("settings.remoteIm.addInstance")}
            </button>
          </div>
        </div>
      </div>

      {/* Bind */}
      <h3 className="settings-page__h2">{t("settings.remoteIm.bind")}</h3>
      {schema.guideKeyPrefix ? (
        <div
          className="rim-callout"
          data-channel-guide={channelId}
          data-feishu-guide={schema.guideFeishu ? "1" : undefined}
          data-validate={schema.guideValidateName}
        >
          <div className="rim-callout__title">
            {t(`${schema.guideKeyPrefix}.guide.title`)}
          </div>
          <ol className="rim-guide-steps">
            {Array.from({ length: schema.guideStepCount ?? 4 }, (_, i) => (
              <li key={i}>{t(`${schema.guideKeyPrefix}.guide.step${i + 1}`)}</li>
            ))}
          </ol>
          <p className="settings-row__hint">
            {t(`${schema.guideKeyPrefix}.guide.softFail`)}
          </p>
        </div>
      ) : null}
      {schema.showIntentsNote ? (
        <div className="rim-callout" data-qqbot-intents="1">
          <div className="rim-callout__title">
            {t("settings.remoteIm.qqbot.intentsTitle")}
          </div>
          <p>{t("settings.remoteIm.qqbot.intentsHint")}</p>
        </div>
      ) : null}
      <div className="settings-card">
        {schema.scanSupport ? (
          <div className="settings-row settings-row--stack">
            <SegmentedControl
              value={bindTab}
              role="tablist"
              large
              ariaLabel={t("settings.remoteIm.bind")}
              onChange={(v) => setBindTab(v as BindTab)}
              options={[
                {
                  value: "scan",
                  label: t("settings.remoteIm.bind.scan"),
                },
                {
                  value: "paste",
                  label: t("settings.remoteIm.bind.paste"),
                },
              ]}
            />
          </div>
        ) : null}

        {schema.scanSupport && bindTab === "scan" ? (
          <div className="settings-row settings-row--stack">
            <div
              className={
                "rim-scan__box" +
                (scanPhase === "done" ? " is-done" : "") +
                (scanPhase === "waiting" ? " is-waiting" : "")
              }
            >
              {scanUri ? (
                <>
                  {scanQr.dataUrl ? (
                    <img className="rim-scan__qr" alt="QR" src={scanQr.dataUrl} />
                  ) : scanQr.error ? (
                    <span role="alert">{t("settings.remoteIm.scan.qrError")}</span>
                  ) : (
                    <span aria-busy="true" aria-hidden="true">…</span>
                  )}
                  <span className="rim-scan__uri">{scanUri}</span>
                </>
              ) : (
                <span>
                  {scanPhase === "done"
                    ? t("settings.remoteIm.scan.done")
                    : t("settings.remoteIm.scan.placeholder")}
                </span>
              )}
            </div>
            <div className="settings-row__hint">
              {t("settings.remoteIm.scan.hint")}
            </div>
            {scanError ? (
              <div className="rim-callout rim-callout--error">{scanError}</div>
            ) : null}
            <div className="rim-btn-row">
              <button
                type="button"
                className="btn btn--primary"
                disabled={scanPhase === "waiting" && !!scanDeviceCode}
                onClick={() => void startRealScan()}
              >
                {t("settings.remoteIm.scan.start")}
              </button>
              {scanUri ? (
                <button
                  type="button"
                  className="btn btn--ghost"
                  onClick={() => {
                    void import("@tauri-apps/api/core")
                      .then(({ invoke }) =>
                        invoke("open_external_url", { url: scanUri }),
                      )
                      .catch(() => {
                        window.open(scanUri, "_blank");
                      });
                  }}
                >
                  {t("settings.remoteIm.scan.openLink")}
                </button>
              ) : null}
            </div>
          </div>
        ) : (
          <>
            {schema.pairPaste === true ? (
            <div className="settings-row settings-row--stack">
              <div className="settings-row__text">
                <div className="settings-row__label">
                  {t("settings.remoteIm.pairPaste")}
                </div>
                <div className="settings-row__desc">
                  {t("settings.remoteIm.pairPasteDesc")}
                </div>
              </div>
              <div className="rim-pair-paste">
                <RimSecretField
                  value={pairPaste}
                  revealed={pairPasteRevealed}
                  onToggleReveal={() =>
                    setPairPasteRevealed((v) => !v)
                  }
                  onChange={setPairPaste}
                  ariaLabel={t("settings.remoteIm.pairPaste")}
                  showLabel={t("settings.remoteIm.showSecret")}
                  hideLabel={t("settings.remoteIm.hideSecret")}
                  placeholder={t("settings.remoteIm.pairPastePlaceholder")}
                />
                <button
                  type="button"
                  className="btn btn--ghost btn--sm"
                  onClick={handlePairPaste}
                >
                  {t("settings.remoteIm.pairPasteApply")}
                </button>
              </div>
            </div>
            ) : null}
            {bindFields.map(renderField)}
          </>
        )}

      </div>

      {/* Minimal ACL on main path */}
      <div className="settings-card">
        <div className="settings-row settings-row--stack">
          <div className="settings-row__text">
            <div className="settings-row__label">
              {t("settings.remoteIm.field.allowFrom")}
            </div>
            <div className="settings-row__desc">
              {t(schema.allowFromHelpKey ?? "settings.remoteIm.field.allowFromHelp")}
            </div>
          </div>
          <input
            className="settings-input"
            value={acl.allowFrom}
            placeholder={schema.allowFromPlaceholder ?? undefined}
            onChange={(e) => setAcl({ ...acl, allowFrom: e.target.value })}
          />
        </div>
      </div>

      {/* Advanced: extra options, ACL detail, project scope, presenter */}
      <div className="settings-card rim-collapse">
        <button
          type="button"
          className="rim-collapse__head"
          onClick={() => setAdvancedOpen((o) => !o)}
          aria-expanded={advancedOpen}
        >
          <span>{t("settings.remoteIm.advanced")}</span>
          <span aria-hidden>{advancedOpen ? "▾" : "▸"}</span>
        </button>
        {advancedOpen ? (
          <div className="rim-collapse__body">
            {advancedFields.map(renderField)}
            <div className="settings-row settings-row--stack">
              <div className="settings-row__label">
                {t("settings.remoteIm.field.allowChat")}
              </div>
              <input
                className="settings-input"
                value={acl.allowChat ?? ""}
                onChange={(e) => setAcl({ ...acl, allowChat: e.target.value })}
              />
            </div>
            <div className="settings-row">
              <div className="settings-row__label">
                {t("settings.remoteIm.field.requireMention")}
              </div>
              <RimCheck
                checked={acl.requireMention}
                ariaLabel={t("settings.remoteIm.field.requireMention")}
                onChange={(next) => setAcl({ ...acl, requireMention: next })}
              />
            </div>
            <div className="settings-row">
              <div className="settings-row__label">
                {t("settings.remoteIm.field.groupOnly")}
              </div>
              <RimCheck
                checked={acl.groupOnly}
                ariaLabel={t("settings.remoteIm.field.groupOnly")}
                onChange={(next) => setAcl({ ...acl, groupOnly: next })}
              />
            </div>
            <div className="settings-row settings-row--stack">
              <div className="settings-row__label">
                {t("settings.remoteIm.field.adminFrom")}
              </div>
              <input
                className="settings-input"
                value={acl.adminFrom ?? ""}
                onChange={(e) => setAcl({ ...acl, adminFrom: e.target.value })}
              />
            </div>
            <div className="settings-row">
              <div className="settings-row__label">
                {t("settings.remoteIm.field.shareSession")}
              </div>
              <RimCheck
                checked={acl.shareSessionInChannel}
                ariaLabel={t("settings.remoteIm.field.shareSession")}
                onChange={(next) =>
                  setAcl({ ...acl, shareSessionInChannel: next })
                }
              />
            </div>
            <div className="settings-row settings-row--stack">
              <div className="settings-row__label">
                {t("settings.remoteIm.projectScope")}
              </div>
              <div className="settings-row__desc">
                {t("settings.remoteIm.projectScopeDesc")}
              </div>
              <RimChoiceRow
                value={projectScopeMode}
                onChange={(v) => {
                  setProjectScopeMode(v as "all_trusted" | "whitelist");
                }}
                options={[
                  {
                    value: "all_trusted",
                    label: t("settings.remoteIm.scope.allTrusted"),
                  },
                  {
                    value: "whitelist",
                    label: t("settings.remoteIm.scope.whitelist"),
                  },
                ]}
              />
              {projectScopeMode === "whitelist" ? (
                trustedProjects.length === 0 ? (
                  <p className="settings-row__hint">
                    {t("settings.remoteIm.scope.noProjects")}
                  </p>
                ) : (
                  <div className="rim-chips">
                    {trustedProjects.map((p) => {
                      const on = whitelist.includes(p.id);
                      return (
                        <button
                          key={p.id}
                          type="button"
                          className={"rim-chip" + (on ? " is-on" : "")}
                          onClick={() => {
                            setWhitelist((prev) =>
                              on
                                ? prev.filter((x) => x !== p.id)
                                : [...prev, p.id],
                            );
                          }}
                        >
                          {p.name}
                        </button>
                      );
                    })}
                  </div>
                )
              ) : null}
            </div>
            <div className="settings-row settings-row--stack">
              <div className="settings-row__label">
                {t("settings.remoteIm.field.presenter")}
              </div>
              <Select
                className="rim-select"
                value={presenter}
                aria-label={t("settings.remoteIm.field.presenter")}
                onChange={(v) => setPresenter(v as PresenterMode)}
                options={[
                  {
                    value: "auto",
                    label: t("settings.remoteIm.presenter.auto"),
                  },
                  {
                    value: "text_only",
                    label: t("settings.remoteIm.presenter.textOnly"),
                  },
                ]}
              />
            </div>
          </div>
        ) : null}
      </div>

      <h3 className="settings-page__h2">{t("settings.remoteIm.doctor")}</h3>
      <div className="settings-card">
        <div className="settings-row">
          <div className="settings-row__text">
            <div className="settings-row__label">
              <IconDoctor size={16} />
              {t("settings.remoteIm.doctor")}
            </div>
            <div className="settings-row__desc">
              {t("settings.remoteIm.doctor.hint")}
            </div>
          </div>
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            onClick={() => setDoctorOpen((o) => !o)}
          >
            {doctorOpen ? "▾" : "▸"}
          </button>
        </div>
        {doctorOpen ? (
          <div className="settings-row settings-row--stack rim-doctor">
            <ul className="rim-help-list">
              <li>
                channel: <code>{channelId}</code>
              </li>
              <li>
                instance: <code>{instance.id}</code>
              </li>
              <li>
                hasCredentials:{" "}
                <code>{instance.hasCredentials ? "yes" : "no"}</code>
              </li>
              <li>
                status: <code>{instance.status}</code>
              </li>
            </ul>
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              onClick={() => {
                const cmd = `grok-app remote-im doctor --channel ${channelId}`;
                void navigator.clipboard?.writeText(cmd).then(() => {
                  setDoctorCopied(true);
                  window.setTimeout(() => setDoctorCopied(false), 1200);
                });
              }}
            >
              {doctorCopied
                ? t("message.copied")
                : t("settings.remoteIm.doctor.copyCmd")}
            </button>
          </div>
        ) : null}
      </div>

      {formError ? (
        <div className="rim-callout rim-callout--error" role="alert">
          {formError}
        </div>
      ) : null}
      {testResult ? (
        <div
          className={
            "rim-callout" + (testResult.ok ? "" : " rim-callout--error")
          }
        >
          {testResult.ok
            ? t("settings.remoteIm.test.ok")
            : t("settings.remoteIm.test.fail", {
                error: sanitizeChannelError(testResult.message) ?? testResult.message,
              })}
        </div>
      ) : null}
      {savedFlash ? (
        <div className="rim-callout rim-callout--ok">
          {t("settings.remoteIm.saved")}
        </div>
      ) : null}

      <div className="rim-actions">
        <button
          type="button"
          className="btn btn--ghost"
          disabled={!!busy}
          onClick={() => void handleTest()}
        >
          {t("settings.remoteIm.testConnection")}
        </button>
        <button
          type="button"
          className="btn btn--primary"
          disabled={!!busy}
          onClick={() => void handleSave()}
        >
          {t("settings.remoteIm.saveConnect")}
        </button>
      </div>

      <h3 className="settings-page__h2">{t("settings.remoteIm.danger")}</h3>
      <div className="settings-card rim-danger">
        <div className="settings-row">
          <div className="settings-row__text">
            <div className="settings-row__label">
              {t("settings.remoteIm.danger.delete")}
            </div>
            <div className="settings-row__desc">
              {t("settings.remoteIm.danger.desc")}
            </div>
          </div>
          <button
            type="button"
            className="btn btn--danger"
            onClick={() => onRequestDelete(instance.id)}
          >
            {t("settings.remoteIm.danger.delete")}
          </button>
        </div>
      </div>
    </div>
  );
}
