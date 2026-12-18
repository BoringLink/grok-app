/**
 * Schema-driven Remote IM channel catalog.
 * Feishu and Lark share one field list (spec §6.1).
 */

import type { ChannelSchema } from "./types";

const SHARED_SESSION = {
  key: "share_session_in_channel",
  labelKey: "settings.remoteIm.field.shareSession",
  control: "checkbox" as const,
  section: "options" as const,
  defaultValue: false,
};

const PROGRESS_STYLE = {
  key: "progress_style",
  labelKey: "settings.remoteIm.field.progressStyle",
  control: "select" as const,
  section: "options" as const,
  defaultValue: "compact",
  choices: [
    { value: "legacy", labelKey: "settings.remoteIm.progress.legacy" },
    { value: "compact", labelKey: "settings.remoteIm.progress.compact" },
    { value: "card", labelKey: "settings.remoteIm.progress.card" },
  ],
};

const REACTION = {
  key: "reaction_emoji",
  labelKey: "settings.remoteIm.field.reactionEmoji",
  control: "text" as const,
  section: "options" as const,
  defaultValue: "",
};

const DONE_EMOJI = {
  key: "done_emoji",
  labelKey: "settings.remoteIm.field.doneEmoji",
  control: "text" as const,
  section: "options" as const,
  defaultValue: "",
};

/** Feishu / Lark §6.1 */
const FEISHU_FIELDS: ChannelSchema["fields"] = [
  {
    key: "app_id",
    labelKey: "settings.remoteIm.field.appId",
    control: "text",
    section: "bind",
    required: true,
    helpKey: "settings.remoteIm.feishu.appIdHelp",
  },
  {
    key: "app_secret",
    labelKey: "settings.remoteIm.field.appSecret",
    control: "password",
    section: "bind",
    required: true,
    secret: true,
    helpKey: "settings.remoteIm.feishu.appSecretHelp",
  },
  {
    key: "domain",
    labelKey: "settings.remoteIm.field.domain",
    control: "select",
    section: "bind",
    defaultValue: "open.feishu.cn",
    helpKey: "settings.remoteIm.feishu.domainHelp",
    choices: [
      {
        value: "open.feishu.cn",
        labelKey: "settings.remoteIm.domain.feishu",
      },
      {
        value: "open.larksuite.com",
        labelKey: "settings.remoteIm.domain.lark",
      },
      { value: "custom", labelKey: "settings.remoteIm.domain.custom" },
    ],
  },
  {
    key: "custom_domain",
    labelKey: "settings.remoteIm.field.customDomain",
    control: "text",
    section: "bind",
    when: { key: "domain", equals: "custom" },
    helpKey: "settings.remoteIm.feishu.customDomainHelp",
  },
  {
    key: "port",
    labelKey: "settings.remoteIm.field.port",
    control: "text",
    section: "advanced",
    helpKey: "settings.remoteIm.field.webhookOnly",
  },
  {
    key: "callback_path",
    labelKey: "settings.remoteIm.field.callbackPath",
    control: "text",
    section: "advanced",
    helpKey: "settings.remoteIm.field.webhookOnly",
  },
  {
    key: "encrypt_key",
    labelKey: "settings.remoteIm.field.encryptKey",
    control: "password",
    section: "advanced",
    secret: true,
    helpKey: "settings.remoteIm.field.webhookOnly",
  },
  {
    key: "enable_feishu_card",
    labelKey: "settings.remoteIm.field.enableFeishuCard",
    control: "toggle",
    section: "options",
    defaultValue: true,
    helpKey: "settings.remoteIm.feishu.enableCardHelp",
  },
  // group_reply_all is inverse of ACL requireMention (§3.2 / §6.1) — not dual-rendered
  {
    key: "group_only",
    labelKey: "settings.remoteIm.field.groupOnly",
    control: "checkbox",
    section: "options",
    defaultValue: false,
  },
  SHARED_SESSION,
  {
    key: "reply_to_trigger",
    labelKey: "settings.remoteIm.field.replyToTrigger",
    control: "checkbox",
    section: "options",
    defaultValue: true,
  },
  { ...PROGRESS_STYLE, defaultValue: "legacy" },
  { ...REACTION, defaultValue: "OnIt" },
  DONE_EMOJI,
  {
    key: "image_batch_window_ms",
    labelKey: "settings.remoteIm.field.imageBatchMs",
    control: "number",
    section: "advanced",
    defaultValue: 500,
  },
];

export const CHANNEL_SCHEMAS: ChannelSchema[] = [
  {
    id: "feishu",
    scanSupport: true,
    pasteSupport: true,
    connectionKey: "settings.remoteIm.conn.websocket",
    nameKey: "settings.remoteIm.channel.feishu",
    fields: FEISHU_FIELDS,
  },
  {
    id: "lark",
    scanSupport: true,
    pasteSupport: true,
    connectionKey: "settings.remoteIm.conn.websocket",
    nameKey: "settings.remoteIm.channel.lark",
    fields: FEISHU_FIELDS.map((f) =>
      f.key === "domain"
        ? { ...f, defaultValue: "open.larksuite.com" }
        : f,
    ),
  },
];
