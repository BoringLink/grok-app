import { beforeEach, describe, expect, it } from "vitest";
import {
  __resetBridgeMock,
  bridgeGetStatus,
  bridgeReloadInstance,
  bridgeStart,
} from "./bridgeClient";
import {
  __resetRemoteImSecretsMock,
  credentialsRefFor,
  remoteImSecretsGetMasked,
  remoteImSecretsPut,
} from "./secretsApi";
import {
  applySaveInstance,
  createDefaultInstance,
  defaultAcl,
  deleteChannelInstance,
  deriveStatus,
  normalizePresenter,
  removeInstance,
} from "./store";

describe("remoteIm deleteChannelInstance", () => {
  beforeEach(() => {
    __resetBridgeMock();
    __resetRemoteImSecretsMock();
  });

  it("clears secrets vault and disconnects Bridge (not just list remove)", async () => {
    const inst = {
      ...createDefaultInstance("feishu"),
      enabled: true,
      hasCredentials: true,
      credentialsRef: credentialsRefFor("feishu", "feishu-default"),
    };
    await remoteImSecretsPut({
      credentialsRef: inst.credentialsRef!,
      channel: "feishu",
      instanceId: inst.id,
      secrets: { app_secret: "must-be-deleted" },
    });
    expect(await remoteImSecretsGetMasked(inst.credentialsRef!)).toBeTruthy();

    await bridgeStart();
    await bridgeReloadInstance(inst);
    let st = await bridgeGetStatus();
    expect(st.connectedChannels.some((c) => c.instanceId === inst.id)).toBe(
      true,
    );

    const result = await deleteChannelInstance({
      list: [inst],
      instanceId: inst.id,
    });

    expect(result.secretsCleared).toBe(true);
    expect(result.disconnected).toBe(true);
    expect(result.list).toEqual([]);
    expect(await remoteImSecretsGetMasked(inst.credentialsRef!)).toBeNull();

    st = await bridgeGetStatus();
    expect(st.connectedChannels.some((c) => c.instanceId === inst.id)).toBe(
      false,
    );
  });

  it("removeInstance alone does NOT clear secrets or disconnect (regression guard)", async () => {
    const inst = {
      ...createDefaultInstance("lark"),
      id: "lark-x",
      enabled: true,
      hasCredentials: true,
      credentialsRef: credentialsRefFor("lark", "lark-x"),
    };
    await remoteImSecretsPut({
      credentialsRef: inst.credentialsRef!,
      channel: "lark",
      instanceId: inst.id,
      secrets: { app_secret: "keep-me" },
    });
    await bridgeStart();
    await bridgeReloadInstance(inst);

    const onlyList = removeInstance([inst], inst.id);
    expect(onlyList).toEqual([]);
    // Still in vault and connected — proves deleteChannelInstance is required
    expect(await remoteImSecretsGetMasked(inst.credentialsRef!)).toBeTruthy();
    const st = await bridgeGetStatus();
    expect(st.connectedChannels.some((c) => c.instanceId === inst.id)).toBe(
      true,
    );
  });

  it("noop when instance missing", async () => {
    const r = await deleteChannelInstance({
      list: [],
      instanceId: "nope",
    });
    expect(r.deleted).toBeNull();
    expect(r.secretsCleared).toBe(false);
    expect(r.disconnected).toBe(false);
  });
});

describe("presenter", () => {
  it("defaults to auto and keeps an explicit text_only request", () => {
    expect(createDefaultInstance("feishu").presenter).toBe("auto");
    expect(normalizePresenter("text_only")).toBe("text_only");
    expect(normalizePresenter(null)).toBe("auto");
    const saved = applySaveInstance({
      channel: "lark",
      instanceId: "lark-default",
      name: "default",
      options: {},
      acl: defaultAcl(),
      projectScope: "all_trusted",
      presenter: "text_only",
      enabled: true,
      hasCredentials: true,
    });
    expect(saved.presenter).toBe("text_only");
  });
});

describe("deriveStatus Bridge honesty", () => {
  it("never reports connected without bridgeLinked", () => {
    const base = {
      ...createDefaultInstance("feishu"),
      hasCredentials: true,
      enabled: true,
    };
    expect(deriveStatus(base, true, false)).toBe("configured");
    expect(deriveStatus(base, true)).toBe("configured");
    expect(deriveStatus(base, true, true)).toBe("connected");
    expect(deriveStatus(base, false, true)).toBe("configured");
  });

  it("reports error whenever lastError is set", () => {
    const base = {
      ...createDefaultInstance("feishu"),
      hasCredentials: true,
      enabled: true,
      lastError: "ws closed",
    };
    expect(deriveStatus(base, true, true)).toBe("error");
  });
});
