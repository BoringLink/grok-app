import { describe, expect, it } from "vitest";
import {
  channelHasDeepHealth,
  channelModeLabel,
  classifyChannelHealth,
  credentialReadiness,
  sanitizeChannelError,
  transportForChannel,
} from "./channelHealth";
import { createDefaultInstance } from "./store";
import type { ChannelInstance } from "./types";

function inst(
  channel: ChannelInstance["channel"],
  patch: Partial<ChannelInstance> = {},
): ChannelInstance {
  return {
    ...createDefaultInstance(channel),
    ...patch,
    channel,
    options: { ...createDefaultInstance(channel).options, ...patch.options },
  };
}

describe("sanitizeChannelError", () => {
  it("redacts token/secret pairs and urls", () => {
    const s = sanitizeChannelError(
      "failed app_secret=superleak token=abc123 https://evil.example/x",
    );
    expect(s).toBeTruthy();
    expect(s!).not.toContain("superleak");
    expect(s!).not.toContain("abc123");
    expect(s!).toContain("[url]");
    expect(s!).toMatch(/••••|\[redacted\]|app_secret=••••/i);
  });

  it("returns null for empty", () => {
    expect(sanitizeChannelError("")).toBeNull();
    expect(sanitizeChannelError(null)).toBeNull();
  });
});

describe("transportForChannel", () => {
  it("maps each supported channel transport; unknown channels degrade to unknown", () => {
    expect(transportForChannel("feishu")).toBe("websocket");
    expect(transportForChannel("lark")).toBe("websocket");
    expect(transportForChannel("telegram")).toBe("long_poll");
    expect(transportForChannel("qqbot")).toBe("websocket");
    expect(transportForChannel("weixin")).toBe("unknown");
  });
});

describe("channelModeLabel", () => {
  it("summarises feishu domain, telegram proxy, and qqbot sandbox", () => {
    expect(channelModeLabel("feishu", { domain: "feishu" })).toBe(
      "domain=feishu",
    );
    expect(channelModeLabel("lark", { domain: "lark" })).toBe("domain=lark");
    expect(channelModeLabel("feishu", { domain: "custom" })).toBe(
      "domain=custom",
    );
    expect(channelModeLabel("telegram", { proxy: "socks5://x" })).toBe("proxy=on");
    expect(channelModeLabel("qqbot", { sandbox: false })).toBe("env=production");
    expect(channelModeLabel("qqbot", { sandbox: true })).toBe("env=sandbox");
  });
});

describe("credentialReadiness", () => {
  it("feishu needs app_id + secret unless hasCredentials", () => {
    const bare = inst("feishu", {
      hasCredentials: false,
      options: { app_id: "" },
    });
    const r = credentialReadiness("feishu", bare);
    expect(r.ready).toBe(false);
    expect(r.missingKeys).toContain("app_id");
    expect(r.missingKeys).toContain("app_secret");

    const saved = inst("feishu", {
      hasCredentials: true,
      options: { app_id: "cli_x" },
    });
    expect(credentialReadiness("feishu", saved).ready).toBe(true);
  });

});

describe("classifyChannelHealth", () => {
  it("feishu: unconfigured → configured → connected with deep hints", () => {
    const bare = inst("feishu", { hasCredentials: false, enabled: false });
    const h0 = classifyChannelHealth({
      instance: bare,
      bridgeRunning: false,
    });
    expect(h0.tone).toBe("unconfigured");
    expect(h0.transport).toBe("websocket");
    expect(channelHasDeepHealth("feishu")).toBe(true);
    expect(h0.hintKeys.some((k) => k.includes("needCredentials"))).toBe(true);
    expect(h0.hintKeys.some((k) => k.includes("feishuWs"))).toBe(true);

    const cfg = inst("feishu", {
      hasCredentials: true,
      enabled: true,
      options: { app_id: "cli_x", domain: "feishu" },
      acl: {
        allowFrom: "*",
        requireMention: true,
        groupOnly: false,
        shareSessionInChannel: false,
      },
    });
    const h1 = classifyChannelHealth({
      instance: cfg,
      bridgeRunning: true,
      bridgeLinked: false,
    });
    expect(h1.tone).toBe("configured");
    expect(h1.openAcl).toBe(true);
    expect(h1.modeLabel).toBe("domain=feishu");
    expect(h1.hintKeys.some((k) => k.includes("openAcl"))).toBe(true);

    const h2 = classifyChannelHealth({
      instance: cfg,
      bridgeRunning: true,
      bridgeLinked: true,
    });
    expect(h2.tone).toBe("connected");
    expect(h2.badgeTone).toBe("ok");
    expect(h2.bridgeLinked).toBe(true);
  });

  it("error tone when lastError set", () => {
    const i = inst("feishu", {
      hasCredentials: true,
      enabled: true,
      lastError: "ws closed",
    });
    const h = classifyChannelHealth({
      instance: i,
      bridgeRunning: true,
      bridgeLinked: true,
    });
    expect(h.tone).toBe("error");
    expect(h.badgeTone).toBe("err");
  });

  it("degrades a host-reported unknown channel to a plain badge without throwing", () => {
    const legacy = {
      ...inst("feishu", { hasCredentials: true, enabled: true }),
      channel: "weixin",
    } as unknown as ChannelInstance;
    const h = classifyChannelHealth({
      instance: legacy,
      bridgeRunning: true,
      bridgeLinked: false,
    });
    expect(h.transport).toBe("unknown");
    expect(h.credentialsReady).toBe(false);
    expect(h.modeLabel).toBeNull();
    expect(channelHasDeepHealth("weixin")).toBe(false);
  });

  it("classifies telegram readiness and transport hints honestly", () => {
    const draft = classifyChannelHealth({
      instance: inst("telegram"),
      bridgeRunning: true,
      bridgeLinked: true,
      secretKeysFilled: new Set(["token"]),
      draftSecrets: { token: "123456789:AAHtokenvalue1234567890" },
    });
    expect(draft.transport).toBe("long_poll");
    expect(draft.transportKey).toBe("settings.remoteIm.conn.longPoll");
    expect(draft.credentialsReady).toBe(true);
    expect(draft.tone).toBe("unconfigured"); // not saved to vault yet — never "connected"
    expect(draft.hintKeys).toContain("settings.remoteIm.health.hint.telegramPoll");

    const saved = inst("telegram", {
      hasCredentials: true,
      enabled: true,
      options: { token: "123456789:AAHtokenvalue1234567890" },
    });
    const live = classifyChannelHealth({
      instance: saved,
      bridgeRunning: true,
      bridgeLinked: true,
    });
    expect(live.tone).toBe("connected");
    expect(channelHasDeepHealth("telegram")).toBe(true);
  });

  it("classifies qqbot readiness and flags open ACL + app id format", () => {
    const badId = classifyChannelHealth({
      instance: inst("qqbot", { options: { app_id: "bad id" } }),
      bridgeRunning: false,
      secretKeysFilled: new Set(["app_secret"]),
    });
    expect(badId.credentialsReady).toBe(false);
    expect(badId.missingKeys).toContain("app_id");

    const ok = classifyChannelHealth({
      instance: inst("qqbot", {
        hasCredentials: true,
        enabled: true,
        options: { app_id: "102012345" },
      }),
      bridgeRunning: true,
      bridgeLinked: true,
    });
    expect(ok.credentialsReady).toBe(true);
    expect(ok.tone).toBe("connected");
    expect(ok.hintKeys).toContain("settings.remoteIm.health.hint.qqbotGateway");
    expect(ok.hintKeys).toContain("settings.remoteIm.health.hint.openAcl");
  });
});
