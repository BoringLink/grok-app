import { describe, expect, it } from "vitest";
import {
  CHANNEL_SCHEMAS,
  REQUIRED_CHANNEL_IDS,
  getChannelSchema,
  isRemoteChannelId,
  knownChannelInstances,
  parseIdSecretPair,
  validateBindFields,
  visibleFields,
} from "./channelSchemas";
import type { ChannelSchema } from "./types";

describe("remoteIm channelSchemas", () => {
  it("lists Feishu, Lark, Telegram Bot, and QQ Bot", () => {
    expect(CHANNEL_SCHEMAS.map((c) => c.id)).toEqual([
      "feishu",
      "lark",
      "telegram",
      "qqbot",
    ]);
    expect(REQUIRED_CHANNEL_IDS).toEqual([
      "feishu",
      "lark",
      "telegram",
      "qqbot",
    ]);
  });

  it("does not recognise removed channel ids", () => {
    for (const id of ["qq", "weixin", "dingtalk", "wps-xiezuo"]) {
      expect(isRemoteChannelId(id)).toBe(false);
      expect(getChannelSchema(id)).toBeUndefined();
    }
  });

  it("feishu has §6.1 bind fields app_id and app_secret as password", () => {
    const feishu = getChannelSchema("feishu");
    expect(feishu?.scanSupport).toBe(true);
    const secret = feishu?.fields.find((f) => f.key === "app_secret");
    expect(secret?.control).toBe("password");
    expect(secret?.secret).toBe(true);
    expect(feishu?.fields.some((f) => f.key === "app_id")).toBe(true);
    expect(feishu?.fields.some((f) => f.key === "enable_feishu_card")).toBe(
      true,
    );
  });

  it("lark shares the feishu field list with the Lark domain default", () => {
    const feishu = getChannelSchema("feishu")!;
    const lark = getChannelSchema("lark")!;
    expect(lark.scanSupport).toBe(true);
    expect(lark.fields.map((f) => f.key)).toEqual(feishu.fields.map((f) => f.key));
    expect(lark.fields.find((f) => f.key === "domain")?.defaultValue).toBe(
      "open.larksuite.com",
    );
  });

  it("hides unwired mention_map / resolve_mentions (B8 honesty)", () => {
    for (const id of ["feishu", "lark"] as const) {
      const fields = getChannelSchema(id)?.fields ?? [];
      expect(fields.some((f) => f.key === "mention_map")).toBe(false);
      expect(fields.some((f) => f.key === "resolve_mentions")).toBe(false);
    }
  });

  it("shows custom_domain only when domain is custom", () => {
    const feishu = getChannelSchema("feishu")!;
    const std = visibleFields(feishu, { domain: "open.feishu.cn" }, "bind");
    expect(std.some((f) => f.key === "custom_domain")).toBe(false);
    const custom = visibleFields(feishu, { domain: "custom" }, "bind");
    expect(custom.some((f) => f.key === "custom_domain")).toBe(true);
  });

  it("reuses vault secrets only when they were visible under saved values", () => {
    const schema: ChannelSchema = {
      id: "feishu",
      scanSupport: false,
      pasteSupport: true,
      connectionKey: "settings.remoteIm.conn.websocket",
      nameKey: "settings.remoteIm.channel.feishu",
      fields: [
        { key: "mode", labelKey: "k", control: "radio", section: "bind" },
        {
          key: "token_a",
          labelKey: "k",
          control: "password",
          section: "bind",
          required: true,
          secret: true,
          when: { key: "mode", equals: "a" },
        },
        {
          key: "token_b",
          labelKey: "k",
          control: "password",
          section: "bind",
          required: true,
          secret: true,
          when: { key: "mode", equals: "b" },
        },
      ],
    };
    const switched = validateBindFields(
      schema,
      { mode: "b" },
      { hasCredentials: true, savedValues: { mode: "a" } },
    );
    expect(switched.missing).toEqual(["token_b"]);
    const sameMode = validateBindFields(
      schema,
      { mode: "a" },
      { hasCredentials: true, savedValues: { mode: "a" } },
    );
    expect(sameMode.ok).toBe(true);
  });

  it("validates required feishu bind fields", () => {
    const feishu = getChannelSchema("feishu")!;
    expect(validateBindFields(feishu, {}).ok).toBe(false);
    expect(
      validateBindFields(feishu, {
        app_id: "cli_x",
        app_secret: "sec",
        domain: "open.feishu.cn",
      }).ok,
    ).toBe(true);
  });

  it("parses cli_id:secret paste pairs", () => {
    expect(parseIdSecretPair("cli_abc:s3cret")).toEqual({
      app_id: "cli_abc",
      app_secret: "s3cret",
    });
    expect(parseIdSecretPair("nope")).toBeNull();
  });

  it("marks secret fields with password control", () => {
    for (const schema of CHANNEL_SCHEMAS) {
      for (const f of schema.fields) {
        if (f.secret) {
          expect(f.control, `${schema.id}.${f.key}`).toBe("password");
        }
      }
    }
  });

  it("keeps instances of supported channels and drops removed channels", () => {
    const kept = knownChannelInstances([
      { id: "fs-1", channel: "feishu" },
      { id: "tg-1", channel: "telegram" },
      { id: "qq-1", channel: "qqbot" },
      { id: "wx-1", channel: "weixin" },
      { id: "lk-1", channel: "lark" },
      null,
      { id: "broken" },
    ]);
    expect(kept.map((i) => i.id)).toEqual(["fs-1", "tg-1", "qq-1", "lk-1"]);
    expect(knownChannelInstances({ nope: true })).toEqual([]);
  });

  it("telegram schema binds masked bot token and optional proxy / thread isolation", () => {
    const tg = getChannelSchema("telegram")!;
    expect(tg.scanSupport).toBe(false);
    expect(tg.pasteSupport).toBe(true);
    const token = tg.fields.find((f) => f.key === "token");
    expect(token).toMatchObject({
      control: "password",
      secret: true,
      required: true,
      section: "bind",
    });
    expect(validateBindFields(tg, { token: "123456789:AAH..." }).ok).toBe(true);
    expect(validateBindFields(tg, {}).ok).toBe(false);
    const advKeys = tg.fields.filter((f) => f.section !== "bind").map((f) => f.key);
    expect(advKeys).toContain("proxy");
    expect(advKeys).toContain("thread_isolation");
  });

  it("qqbot schema binds app_id + app_secret and optional intents/sandbox", () => {
    const qq = getChannelSchema("qqbot")!;
    expect(qq.scanSupport).toBe(false);
    expect(validateBindFields(qq, { app_id: "102012345" }).ok).toBe(false);
    expect(
      validateBindFields(qq, { app_id: "102012345", app_secret: "sec" }).ok,
    ).toBe(true);
    const keys = qq.fields.map((f) => f.key);
    expect(keys).toContain("intents");
    expect(keys).toContain("sandbox");
  });
});
