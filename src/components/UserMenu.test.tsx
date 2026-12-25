/**
 * @vitest-environment jsdom
 */

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { UserMenu } from "./UserMenu";
import { MENU_AIM_INTENT_DELAY_MS } from "@/lib/menuAim";

afterEach(cleanup);

vi.mock("@/lib/floatingMenu", () => ({
  FLOATING_MENU_Z_INDEX: 13_000,
  useFloatingMenu: () => ({
    pos: { top: 100, left: 10 },
    style: { position: "fixed" },
    settled: true,
  }),
}));

const labels = {
  theme: "Theme",
  themeSystem: "System",
  themeLight: "Light",
  themeDark: "Dark",
  login: "Log in",
  logout: "Log out",
};

function Harness({ collapsed }: { collapsed: boolean }) {
  const [open, setOpen] = useState(true);
  return (
    <>
      <output data-testid="open">{String(open)}</output>
      <UserMenu
        open={open}
        closeImmediately={collapsed}
        onClose={() => setOpen(false)}
        theme="dark"
        themePreference="dark"
        labels={labels}
        account={null}
        activeProvider={null}
        accountBusy={false}
        onTheme={() => undefined}
        onLogin={() => undefined}
        onLogout={() => undefined}
      >
        <button type="button">Account</button>
      </UserMenu>
    </>
  );
}

it("opens the theme editor from the theme submenu footer group", async () => {
  const onThemeEditor = vi.fn();
  const view = render(
    <UserMenu
      open
      onClose={() => undefined}
      theme="dark"
      themePreference="dark"
      labels={{ ...labels, themeEditor: "Theme editor" }}
      account={null}
      activeProvider={null}
      accountBusy={false}
      onTheme={() => undefined}
      onThemeEditor={onThemeEditor}
      onLogin={() => undefined}
      onLogout={() => undefined}
    >
      <button type="button">Account</button>
    </UserMenu>,
  );

  const themeItem = screen.getByRole("menuitem", { name: "Theme" });
  fireEvent.mouseEnter(themeItem);
  // A pointer enters the row before click. The click must not immediately
  // close the submenu that pointer entry just opened.
  fireEvent.click(themeItem);
  expect(themeItem.getAttribute("aria-expanded")).toBe("true");
  const editor = await screen.findByRole("menuitem", { name: "Theme editor" });
  expect(document.querySelector(".user-menu__flyout-sep")).not.toBeNull();
  fireEvent.click(editor);
  expect(onThemeEditor).toHaveBeenCalledTimes(1);
  view.rerender(
    <UserMenu
      open={false}
      onClose={() => undefined}
      theme="dark"
      themePreference="dark"
      labels={{ ...labels, themeEditor: "Theme editor" }}
      account={null}
      activeProvider={null}
      accountBusy={false}
      onTheme={() => undefined}
      onThemeEditor={onThemeEditor}
      onLogin={() => undefined}
      onLogout={() => undefined}
    >
      <button type="button">Account</button>
    </UserMenu>,
  );
  await waitFor(() =>
    expect(document.querySelector(".user-menu__pop--portal")).toBeNull(),
  );
  view.unmount();
});

it("does not put quota or settings in the account menu", async () => {
  const view = render(
    <UserMenu
      open
      onClose={() => undefined}
      theme="dark"
      themePreference="dark"
      labels={labels}
      account={null}
      activeProvider={null}
      accountBusy={false}
      onTheme={() => undefined}
      onLogin={() => undefined}
      onLogout={() => undefined}
    >
      <button type="button">Account</button>
    </UserMenu>,
  );
  expect(document.querySelector(".user-menu__account")).toBeNull();
  expect(screen.queryByRole("menuitem", { name: "Settings" })).toBeNull();
  expect(screen.getByRole("menuitem", { name: "Theme" })).toBeTruthy();
  view.rerender(
    <UserMenu
      open={false}
      onClose={() => undefined}
      theme="dark"
      themePreference="dark"
      labels={labels}
      account={null}
      activeProvider={null}
      accountBusy={false}
      onTheme={() => undefined}
      onLogin={() => undefined}
      onLogout={() => undefined}
    >
      <button type="button">Account</button>
    </UserMenu>,
  );
  await waitFor(() =>
    expect(document.querySelector(".user-menu__pop--portal")).toBeNull(),
  );
  view.unmount();
});

it("clears an open account menu when the sidebar collapses", async () => {
  const view = render(<Harness collapsed={false} />);
  expect(document.querySelector(".user-menu__pop--portal")).not.toBeNull();

  view.rerender(<Harness collapsed />);
  expect(document.querySelector(".user-menu__pop--portal")).toBeNull();
  await waitFor(() =>
    expect(screen.getByTestId("open").textContent).toBe("false"),
  );

  view.rerender(<Harness collapsed={false} />);
  expect(document.querySelector(".user-menu__pop--portal")).toBeNull();
});

it("lists saved official accounts with remaining quota and switches on click", async () => {
  const onSwitchAccount = vi.fn();
  const onAccountSettings = vi.fn();
  const account = {
    profile: {
      signedIn: true,
      name: "Alice",
      email: "alice@x.ai",
      userId: "u1",
    },
    channel: "official_oauth" as const,
    billing: {
      plan: "SuperGrok",
      usedPercent: 40,
      remainingPercent: 60,
      resetsAt: null,
      fetchedAt: null,
    },
  };
  render(
    <UserMenu
      open
      onClose={() => undefined}
      theme="dark"
      themePreference="dark"
      labels={{
        ...labels,
        remaining: "remaining",
        profileActive: "Active",
        switchTo: "Switch to",
        resetsAt: "Resets",
      }}
      account={account as never}
      activeProvider={null}
      accountBusy={false}
      savedAccounts={[
        {
          id: "a1",
          email: "alice@x.ai",
          displayName: "Alice",
          label: "Alice",
          updatedAt: "",
        },
        {
          id: "a2",
          email: "bob@x.ai",
          displayName: "Bob",
          label: "Bob",
          updatedAt: "",
        },
      ]}
      activeAccountId="a1"
      accountQuotas={{
        a2: {
          remainingPercent: 25,
          usedPercent: 75,
          resetsAt: null,
          available: true,
        },
      }}
      onSwitchAccount={onSwitchAccount}
      onAccountSettings={onAccountSettings}
      onTheme={() => undefined}
      onLogin={() => undefined}
      onLogout={() => undefined}
    >
      <button type="button">Account</button>
    </UserMenu>,
  );

  await waitFor(() =>
    expect(screen.getByTestId("user-menu-accounts")).toBeTruthy(),
  );
  expect(screen.getByRole("menuitem", { name: "Alice, Active" })).toBeTruthy();
  expect(screen.getByRole("menuitem", { name: "Switch to: Bob" })).toBeTruthy();
  expect(screen.getByText("25% remaining")).toBeTruthy();

  fireEvent.click(screen.getByRole("menuitem", { name: "Switch to: Bob" }));
  expect(onSwitchAccount).toHaveBeenCalledWith("a2");

  fireEvent.click(screen.getByRole("menuitem", { name: "Alice, Active" }));
  expect(onAccountSettings).toHaveBeenCalled();
});

it("hides the single-account row when the top quota card is already shown", async () => {
  const account = {
    profile: {
      signedIn: true,
      name: "Alice",
      email: "alice@x.ai",
      userId: "u1",
    },
    channel: "official_oauth" as const,
    billing: null,
  };
  render(
    <UserMenu
      open
      onClose={() => undefined}
      theme="dark"
      themePreference="dark"
      labels={{ ...labels, remaining: "remaining" }}
      account={account as never}
      activeProvider={null}
      accountBusy={false}
      officialQuota={{
        plan: "Pro",
        resetText: null,
        remainLabel: "25%",
        usedPercent: 75,
        barFillClass: "",
      }}
      savedAccounts={[
        {
          id: "a1",
          email: "alice@x.ai",
          displayName: "Alice",
          label: "Alice",
          updatedAt: "",
        },
      ]}
      activeAccountId="a1"
      onTheme={() => undefined}
      onLogin={() => undefined}
      onLogout={() => undefined}
    >
      <button type="button">Account</button>
    </UserMenu>,
  );

  await waitFor(() =>
    expect(screen.getByTestId("user-menu-quota")).toBeTruthy(),
  );
  expect(screen.queryByTestId("user-menu-accounts")).toBeNull();
  expect(screen.getByTestId("user-menu-quota").textContent).toContain("25%");
});

it("keeps the theme flyout open along the Menu Aim diagonal and releases protection after entering it", async () => {
  vi.useFakeTimers();
  const originalRect = HTMLElement.prototype.getBoundingClientRect;
  HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    if (this.classList.contains("user-menu__item--submenu")) {
      return {
        left: 100, right: 260, top: 400, bottom: 432,
        width: 160, height: 32, x: 100, y: 400,
        toJSON: () => ({}),
      } as DOMRect;
    }
    if (this.classList.contains("user-menu__flyout")) {
      return {
        left: 264, right: 412, top: 360, bottom: 560,
        width: 148, height: 200, x: 264, y: 360,
        toJSON: () => ({}),
      } as DOMRect;
    }
    return originalRect.call(this);
  };

  try {
    const onTheme = vi.fn();
    const onClose = vi.fn();
    render(
      <UserMenu
        open
        onClose={onClose}
        theme="dark"
        themePreference="dark"
        labels={labels}
        account={null}
        activeProvider={null}
        accountBusy={false}
        onTheme={onTheme}
        onLogin={() => undefined}
        onLogout={() => undefined}
      >
        <button type="button">Account</button>
      </UserMenu>,
    );

    const themeItem = screen.getByRole("menuitem", { name: "Theme" });
    fireEvent.mouseEnter(themeItem, { clientX: 220, clientY: 415 });
    expect(themeItem.getAttribute("aria-expanded")).toBe("true");

    // 浮层挂载后获取 DOM
    const flyout = document.querySelector<HTMLElement>(".user-menu__flyout")!;
    expect(flyout).not.toBeNull();

    // 离开 Theme 行后斜穿下方兄弟行区域 (250, 455)：A=(220,415), B=(264,360), C=(264,560) → 在走廊内
    fireEvent.mouseLeave(themeItem, { clientX: 250, clientY: 425 });
    fireEvent.mouseMove(document.body, { clientX: 252, clientY: 452, bubbles: true });
    expect(themeItem.getAttribute("aria-expanded")).toBe("true");

    // 进入子菜单面板内部 → 解除保护
    fireEvent.mouseEnter(flyout, { clientX: 300, clientY: 460 });
    fireEvent.mouseMove(document.body, { clientX: 300, clientY: 460, bubbles: true });
    expect(themeItem.getAttribute("aria-expanded")).toBe("true");

    // 点击 Dark 项触发 onTheme 并关闭菜单
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Dark" }));
    expect(onTheme).toHaveBeenCalledWith("dark");
    expect(onClose).toHaveBeenCalledTimes(1);
  } finally {
    HTMLElement.prototype.getBoundingClientRect = originalRect;
    vi.useRealTimers();
  }
});

it("closes the theme flyout after intent delay when pointer leaves the safe zone, and Escape closes flyout first", async () => {
  vi.useFakeTimers();
  const originalRect = HTMLElement.prototype.getBoundingClientRect;
  HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    if (this.classList.contains("user-menu__item--submenu")) {
      return {
        left: 100, right: 260, top: 400, bottom: 432,
        width: 160, height: 32, x: 100, y: 400,
        toJSON: () => ({}),
      } as DOMRect;
    }
    if (this.classList.contains("user-menu__flyout")) {
      return {
        left: 264, right: 412, top: 360, bottom: 560,
        width: 148, height: 200, x: 264, y: 360,
        toJSON: () => ({}),
      } as DOMRect;
    }
    return originalRect.call(this);
  };

  try {
    const onClose = vi.fn();
    render(
      <UserMenu
        open
        onClose={onClose}
        theme="dark"
        themePreference="dark"
        labels={labels}
        account={null}
        activeProvider={null}
        accountBusy={false}
        onTheme={() => undefined}
        onLogin={() => undefined}
        onLogout={() => undefined}
      >
        <button type="button">Account</button>
      </UserMenu>,
    );

    const themeItem = screen.getByRole("menuitem", { name: "Theme" });
    fireEvent.mouseEnter(themeItem, { clientX: 180, clientY: 415 });
    expect(themeItem.getAttribute("aria-expanded")).toBe("true");

    // 直接移到左侧远离走廊的空白区 (30, 600)
    fireEvent.mouseLeave(themeItem, { clientX: 30, clientY: 600 });
    fireEvent.mouseMove(document.body, { clientX: 30, clientY: 600, bubbles: true });
    act(() => {
      vi.advanceTimersByTime(MENU_AIM_INTENT_DELAY_MS + 30);
    });
    expect(themeItem.getAttribute("aria-expanded")).toBe("false");

    // 重新打开后按 Escape：只收起主题子菜单，不触发外层关闭
    fireEvent.mouseEnter(themeItem, { clientX: 180, clientY: 415 });
    expect(themeItem.getAttribute("aria-expanded")).toBe("true");
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(themeItem.getAttribute("aria-expanded")).toBe("false");
    expect(onClose).not.toHaveBeenCalled();
  } finally {
    HTMLElement.prototype.getBoundingClientRect = originalRect;
    vi.useRealTimers();
  }
});
