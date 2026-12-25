/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "@testing-library/react";

const apiMock = vi.hoisted(() => ({
  isTauri: vi.fn(() => true),
  sessionEnvGet: vi.fn(),
  sessionEnvSet: vi.fn(),
}));

vi.mock("@/lib/api", () => apiMock);

import { EnvVarsBlock } from "./EnvVarsBlock";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  apiMock.isTauri.mockReturnValue(true);
});

describe("EnvVarsBlock", () => {
  it("shows agent environment variables masked and reveals on demand", async () => {
    apiMock.sessionEnvGet.mockResolvedValue({
      sessionId: "s1",
      vars: [{ key: "TEST_API_KEY", value: "sk-test-secret" }],
    });
    render(<EnvVarsBlock locale="en" active sessionId="s1" />);
    const valueInput = (await screen.findByTestId(
      "env-var-value-0",
    )) as HTMLInputElement;
    expect(valueInput.type).toBe("password");
    expect(valueInput.value).toBe("sk-test-secret");
    expect(
      screen.getByText("Injected into this chat's agent runtime."),
    ).toBeTruthy();
    fireEvent.click(screen.getByTestId("env-var-reveal-0"));
    expect(valueInput.type).toBe("text");
    expect(apiMock.sessionEnvGet).toHaveBeenCalledWith("s1");
  });

  it("validates, saves and reports the agent runtime restart", async () => {
    apiMock.sessionEnvGet.mockResolvedValue({ sessionId: "s1", vars: [] });
    apiMock.sessionEnvSet.mockResolvedValue({
      sessionId: "s1",
      vars: [{ key: "BASE_URL", value: "https://test.example" }],
      agentRestart: "requested",
    });
    render(<EnvVarsBlock locale="en" active sessionId="s1" />);
    await screen.findByTestId("env-vars-empty");
    fireEvent.click(screen.getByTestId("env-var-add"));
    fireEvent.change(screen.getByTestId("env-var-key-0"), {
      target: { value: " BASE_URL " },
    });
    fireEvent.change(screen.getByTestId("env-var-value-0"), {
      target: { value: "https://test.example" },
    });
    fireEvent.click(screen.getByTestId("env-vars-save"));
    await waitFor(() => expect(apiMock.sessionEnvSet).toHaveBeenCalledOnce());
    expect(apiMock.sessionEnvSet).toHaveBeenCalledWith("s1", [
      { key: "BASE_URL", value: "https://test.example" },
    ]);
    const notice = await screen.findByTestId("env-vars-notice");
    expect(notice.textContent).toContain("Applied to the agent runtime");
    expect(notice.textContent).toContain("agent restarts");
  });

  it("says the agent picks values up on its next start when none is running", async () => {
    apiMock.sessionEnvGet.mockResolvedValue({ sessionId: "s1", vars: [] });
    apiMock.sessionEnvSet.mockResolvedValue({
      sessionId: "s1",
      vars: [{ key: "BASE_URL", value: "https://test.example" }],
      agentRestart: "none",
    });
    render(<EnvVarsBlock locale="en" active sessionId="s1" />);
    await screen.findByTestId("env-vars-empty");
    fireEvent.click(screen.getByTestId("env-var-add"));
    fireEvent.change(screen.getByTestId("env-var-key-0"), {
      target: { value: "BASE_URL" },
    });
    fireEvent.change(screen.getByTestId("env-var-value-0"), {
      target: { value: "https://test.example" },
    });
    fireEvent.click(screen.getByTestId("env-vars-save"));
    const notice = await screen.findByTestId("env-vars-notice");
    expect(notice.textContent).toContain("agent picks these up on its next start");
    expect(notice.textContent).not.toContain("restarts");
  });

  it("blocks reserved names before calling the host", async () => {
    apiMock.sessionEnvGet.mockResolvedValue({ sessionId: "s1", vars: [] });
    render(<EnvVarsBlock locale="en" active sessionId="s1" />);
    await screen.findByTestId("env-vars-empty");
    fireEvent.click(screen.getByTestId("env-var-add"));
    fireEvent.change(screen.getByTestId("env-var-key-0"), {
      target: { value: "GROK_HOME" },
    });
    fireEvent.click(screen.getByTestId("env-vars-save"));
    const error = await screen.findByTestId("env-vars-error");
    expect(error.textContent).toContain("GROK_HOME");
    expect(apiMock.sessionEnvSet).not.toHaveBeenCalled();
  });

  it("asks for a chat session when none exists yet", () => {
    render(<EnvVarsBlock locale="en" active sessionId={null} />);
    expect(screen.getByTestId("env-vars-need-session")).toBeTruthy();
    expect(apiMock.sessionEnvGet).not.toHaveBeenCalled();
  });

  it("explains that SSH projects cannot receive local env vars", () => {
    render(<EnvVarsBlock locale="en" active sessionId="s1" remote />);
    expect(screen.getByTestId("env-vars-remote")).toBeTruthy();
    expect(apiMock.sessionEnvGet).not.toHaveBeenCalled();
    expect(screen.queryByTestId("env-var-add")).toBeNull();
  });

  it("never flashes an old chat's saved values after switching chats mid-save", async () => {
    let resolveSave: ((v: unknown) => void) | null = null;
    apiMock.sessionEnvGet.mockImplementation(async (id: string) => ({
      sessionId: id,
      vars:
        id === "s1"
          ? [{ key: "A_KEY", value: "secret-a" }]
          : [{ key: "B_KEY", value: "secret-b" }],
    }));
    apiMock.sessionEnvSet.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSave = resolve;
        }),
    );
    const { rerender } = render(
      <EnvVarsBlock locale="en" active sessionId="s1" />,
    );
    const valueInput = (await screen.findByTestId(
      "env-var-value-0",
    )) as HTMLInputElement;
    fireEvent.change(valueInput, { target: { value: "secret-a2" } });
    fireEvent.click(screen.getByTestId("env-vars-save"));
    await waitFor(() => expect(apiMock.sessionEnvSet).toHaveBeenCalledOnce());

    rerender(<EnvVarsBlock locale="en" active sessionId="s2" />);
    await waitFor(() => {
      const input = screen.getByTestId("env-var-key-0") as HTMLInputElement;
      expect(input.value).toBe("B_KEY");
    });
    await act(async () => {
      resolveSave?.({
        sessionId: "s1",
        vars: [{ key: "A_KEY", value: "secret-a2" }],
        agentRestart: "requested",
      });
    });
    const keyInput = screen.getByTestId("env-var-key-0") as HTMLInputElement;
    const valueAfter = screen.getByTestId(
      "env-var-value-0",
    ) as HTMLInputElement;
    expect(keyInput.value).toBe("B_KEY");
    expect(valueAfter.value).toBe("secret-b");
    expect(screen.queryByTestId("env-vars-notice")).toBeNull();
  });

  it("never shows a revealed secret after switching chats while parked", async () => {
    apiMock.sessionEnvGet.mockImplementation(async (id: string) => ({
      sessionId: id,
      vars:
        id === "s1"
          ? [{ key: "A_KEY", value: "secret-a" }]
          : [{ key: "B_KEY", value: "secret-b" }],
    }));
    const { rerender } = render(
      <EnvVarsBlock locale="en" active sessionId="s1" />,
    );
    const valueInput = (await screen.findByTestId(
      "env-var-value-0",
    )) as HTMLInputElement;
    fireEvent.click(screen.getByTestId("env-var-reveal-0"));
    expect(valueInput.type).toBe("text");

    rerender(<EnvVarsBlock locale="en" active={false} sessionId="s2" />);
    expect(screen.queryByTestId("env-var-value-0")).toBeNull();
    expect(screen.queryByDisplayValue("secret-a")).toBeNull();

    rerender(<EnvVarsBlock locale="en" active sessionId="s2" />);
    await waitFor(() => {
      expect(
        (screen.getByTestId("env-var-key-0") as HTMLInputElement).value,
      ).toBe("B_KEY");
    });
    expect(screen.queryByDisplayValue("secret-a")).toBeNull();
  });

  it("disables adding until the saved vars finish loading", async () => {
    let resolveGet: ((v: unknown) => void) | null = null;
    apiMock.sessionEnvGet.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveGet = resolve;
        }),
    );
    render(<EnvVarsBlock locale="en" active sessionId="s1" />);
    const addBtn = screen.getByTestId("env-var-add") as HTMLButtonElement;
    expect(addBtn.disabled).toBe(true);
    await act(async () => {
      resolveGet?.({ sessionId: "s1", vars: [] });
    });
    await waitFor(() =>
      expect((screen.getByTestId("env-var-add") as HTMLButtonElement).disabled).toBe(
        false,
      ),
    );
    expect(screen.getByTestId("env-vars-empty")).toBeTruthy();
  });

  it("reports the saved count for the active-env indicator", async () => {
    const onCountChange = vi.fn();
    apiMock.sessionEnvGet.mockResolvedValue({
      sessionId: "s1",
      vars: [
        { key: "A_KEY", value: "1" },
        { key: "B_KEY", value: "2" },
      ],
    });
    render(
      <EnvVarsBlock
        locale="en"
        active
        sessionId="s1"
        onCountChange={onCountChange}
      />,
    );
    await screen.findByTestId("env-var-value-0");
    expect(onCountChange).toHaveBeenCalledWith(2);
  });

  it("does not treat reveal as a dirty edit", async () => {
    apiMock.sessionEnvGet.mockResolvedValue({
      sessionId: "s1",
      vars: [{ key: "API_KEY", value: "secret" }],
    });
    render(<EnvVarsBlock locale="en" active sessionId="s1" />);
    await screen.findByTestId("env-var-value-0");
    const saveBtn = screen.getByTestId("env-vars-save") as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(true);
    fireEvent.click(screen.getByTestId("env-var-reveal-0"));
    expect(saveBtn.disabled).toBe(true);
    fireEvent.change(screen.getByTestId("env-var-value-0"), {
      target: { value: "changed" },
    });
    expect(saveBtn.disabled).toBe(false);
  });
});
