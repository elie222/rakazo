// @vitest-environment ctrl-dom
import type { DesktopUpdateState, WorkspaceAppDescriptor } from "@rakazo/contracts";
import { CHANGELOG_URL, WORKSPACE_APPS } from "@rakazo/contracts";
import { Toaster } from "@rakazo/ui-web";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DesktopUpdatesProvider } from "../../../components/DesktopUpdates";
import { SidebarFooter, sidebarMarkCount } from "./sidebar-footer";

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  delete window.rakazoDesktop;
  vi.restoreAllMocks();
});
async function render(
  name = "Demo User",
  image?: string,
  onIntegrations = vi.fn(),
  workspaceApps?: readonly WorkspaceAppDescriptor[],
  logos?: Array<{ name: string; logo?: string }>,
) {
  const email = "account@rakazo.test";
  await act(async () =>
    root.render(
      <DesktopUpdatesProvider>
        <SidebarFooter
          logos={logos}
          name={name}
          initials={name
            .split(" ")
            .map((part) => part[0])
            .join("")
            .slice(0, 2)
            .toUpperCase()}
          image={image}
          email={email}
          open
          onOpenChange={() => {}}
          onIntegrations={onIntegrations}
          onSkills={vi.fn()}
          workspaceApps={workspaceApps}
          onWorkspaceApp={workspaceApps ? vi.fn() : undefined}
          onArtifacts={() => {}}
          onSettings={() => {}}
          onLogOut={() => {}}
          signingOut={false}
          logOutError={null}
        />
        <Toaster />
      </DesktopUpdatesProvider>,
    ),
  );
}
function bridge(phase: DesktopUpdateState["phase"], percent: number | null = null) {
  const state: DesktopUpdateState = {
    phase,
    currentVersion: "0.1.0",
    availableVersion: "0.2.0",
    percent,
    message: null,
    checkedAt: null,
  };
  const install = vi.fn(async () => state);
  window.rakazoDesktop = {
    platform: "darwin",
    window: {
      close: async () => {},
      minimize: async () => {},
      toggleMaximize: async () => {},
      state: async () => ({ minimized: false, maximized: false, fullScreen: false }),
    },
    oauth: { onCallback: () => () => {} },
    update: {
      state: async () => state,
      install,
      download: async () => state,
      check: async () => state,
    },
  };
  return install;
}
it("hides update controls without a desktop bridge", async () => {
  await render();
  expect(document.querySelector('[aria-label="Install update"]')).toBeNull();
  expect(document.body.textContent).not.toContain("New update available");
});
it.each(["unsupported", "idle", "checking", "error"] as const)(
  "hides install controls in phase %s",
  async (phase) => {
    bridge(phase);
    await render();
    expect(document.querySelector('[aria-label="Install update"]')).toBeNull();
    expect(document.body.textContent).not.toContain("New update available");
  },
);
it("shows determinate download progress in the footer circle", async () => {
  const install = bridge("downloading", 50);
  await render("Ada Lovelace");
  const progress = document.querySelector<HTMLButtonElement>(
    '[aria-label="Downloading update… 50%"]',
  )!;
  expect(progress).not.toBeNull();
  expect(progress.getAttribute("aria-disabled")).toBe("true");
  expect(progress.getAttribute("aria-busy")).toBe("true");
  const arc = progress.querySelectorAll("circle")[1]!;
  const dashArray = Number(arc.getAttribute("stroke-dasharray"));
  const dashOffset = Number(arc.getAttribute("stroke-dashoffset"));
  expect(dashOffset).toBeCloseTo(dashArray / 2, 1);
  await act(async () => progress.click());
  expect(install).not.toHaveBeenCalled();
});
it("installs the ready update only through the footer button and shows progress", async () => {
  const install = bridge("ready");
  await render("Ada Lovelace");
  const icon = document.querySelector<HTMLButtonElement>('[aria-label="Install update"]')!;
  expect(icon).not.toBeNull();
  expect(document.body.textContent).not.toContain("New update available");
  await act(async () => icon.click());
  expect(install).toHaveBeenCalledTimes(1);
  const progress = document.querySelector<HTMLButtonElement>(
    '[aria-label="Restarting to update…"]',
  )!;
  expect(progress).not.toBeNull();
  expect(progress.getAttribute("aria-disabled")).toBe("true");
  expect(progress.getAttribute("aria-busy")).toBe("true");
  await act(async () => progress.click());
  expect(install).toHaveBeenCalledTimes(1);
  expect(
    [...document.querySelectorAll("button")].some((button) => button.textContent === "Install"),
  ).toBe(false);
});
it("shows progress in the footer circle while the desktop shell reports installing", async () => {
  bridge("installing");
  await render("Ada Lovelace");
  const progress = document.querySelector<HTMLButtonElement>(
    '[aria-label="Restarting to update…"]',
  )!;
  expect(progress).not.toBeNull();
  expect(progress.getAttribute("aria-disabled")).toBe("true");
  expect(progress.getAttribute("aria-busy")).toBe("true");
});
it("shows the account image and falls back to the initial after a load error", async () => {
  await render("Ada Lovelace", "https://example.test/avatar.png");
  const trigger = host.querySelector('[data-testid="user-menu-trigger"]')!;
  const image = trigger.querySelector("img")!;
  expect(image.src).toBe("https://example.test/avatar.png");
  await act(async () => image.dispatchEvent(new Event("error")));
  expect(trigger.querySelector("img")).toBeNull();
  expect(trigger.textContent).toBe("AL");
});

it("opens integrations and keeps the existing account actions and links", async () => {
  const onIntegrations = vi.fn();
  await render("Demo User", undefined, onIntegrations, WORKSPACE_APPS);
  const connect = [...host.querySelectorAll("button")].find((button) =>
    button.textContent?.includes("Connect apps"),
  )!;
  await act(async () => connect.click());
  expect(onIntegrations).toHaveBeenCalledOnce();
  const menu = document.querySelector('[data-slot="popover-content"]')!;
  expect([...menu.querySelectorAll("button, a")].map((row) => row.textContent)).toEqual([
    "Settings",
    "Skills",
    "Artifacts",
    "Dashboard",
    "Mail",
    "Calendar",
    "Lists",
    "Get the desktop app",
    "Docs",
    "Changelog",
    "Log out",
  ]);
  const changelog = [...menu.querySelectorAll("a")].find(
    (link) => link.textContent === "Changelog",
  );
  expect(changelog?.getAttribute("href")).toBe(CHANGELOG_URL);
  expect(host.querySelector('[data-testid="user-menu-trigger"]')?.getAttribute("aria-label")).toBe(
    "Account menu for Demo User",
  );
});

it("triggers onFeedback when Send feedback is clicked", async () => {
  const onFeedback = vi.fn();
  await act(async () =>
    root.render(
      <DesktopUpdatesProvider>
        <SidebarFooter
          name="Demo User"
          initials="DU"
          open
          onOpenChange={() => {}}
          onIntegrations={() => {}}
          onSkills={() => {}}
          onArtifacts={() => {}}
          onSettings={() => {}}
          onFeedback={onFeedback}
          onLogOut={() => {}}
          signingOut={false}
          logOutError={null}
        />
        <Toaster />
      </DesktopUpdatesProvider>,
    ),
  );
  const button = [...document.querySelectorAll("button")].find(
    (row) => row.textContent === "Send feedback",
  )!;
  await act(async () => button.click());
  expect(onFeedback).toHaveBeenCalledOnce();
});
it("omits Board when unavailable", async () => {
  await render();
  expect(document.querySelector('[data-slot="popover-content"]')?.textContent).not.toContain(
    "Tasks",
  );
});

it.each([
  ["Windows", "Windows", 0, "Get the desktop app", "https://rakazo.com/download/"],
  ["Macintosh", "MacIntel", 0, "Get the desktop app", "https://rakazo.com/download/"],
  ["Linux", "Linux x86_64", 0, "Get the desktop app", "https://rakazo.com/download/"],
  [
    "Android",
    "Linux armv8l",
    5,
    "Get the mobile app",
    "https://play.google.com/store/apps/details?id=com.rakazo.app",
  ],
  ["iPhone", "iPhone", 5, "Get the mobile app", "https://apps.apple.com/app/rakazo/id6801531099"],
  [
    "Macintosh",
    "MacIntel",
    5,
    "Get the mobile app",
    "https://apps.apple.com/app/rakazo/id6801531099",
  ],
])(
  "offers the right download for %s (%s, %i touch points)",
  async (agent, platform, touch, label, href) => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(agent);
    vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
    // jsdom does not implement maxTouchPoints.
    Object.defineProperty(navigator, "maxTouchPoints", { configurable: true, value: touch });
    try {
      await render();
      const download = [...document.querySelectorAll("a")].filter((link) =>
        ["Get the desktop app", "Get the mobile app"].includes(link.textContent ?? ""),
      );
      expect(download).toHaveLength(1);
      expect(download[0]?.textContent).toBe(label);
      expect(download[0]?.href).toBe(href);
    } finally {
      Reflect.deleteProperty(navigator, "maxTouchPoints");
    }
  },
);

it("keeps the mobile app link in the installed desktop app", async () => {
  bridge("idle");
  await render();
  expect(document.body.textContent).not.toContain("Get the desktop app");
  const mobile = [...document.querySelectorAll("a")].find(
    (link) => link.textContent === "Get the mobile app",
  );
  expect(mobile?.href).toBe("https://apps.apple.com/app/rakazo/id6801531099");
});

it("falls back when app artwork fails and accepts replacement artwork", async () => {
  await render("Demo User", undefined, undefined, undefined, [
    { name: "Slack", logo: "https://example.test/slack.svg" },
  ]);
  const pill = [...host.querySelectorAll("button")].find((button) =>
    button.textContent?.includes("Connect apps"),
  )!;
  await act(async () => pill.querySelector("img")!.dispatchEvent(new Event("error")));
  expect(pill.querySelector("img")).toBeNull();
  expect(pill.textContent).toContain("S");
  await render("Demo User", undefined, undefined, undefined, [
    { name: "Slack", logo: "https://example.test/new-slack.svg" },
  ]);
  expect(pill.querySelector("img")?.src).toBe("https://example.test/new-slack.svg");
});
it.each(["throw", "state"] as const)(
  "reveals a %s install failure after Later",
  async (failure) => {
    const install = bridge("ready");
    if (failure === "throw") install.mockRejectedValueOnce(new Error("offline"));
    else
      install.mockResolvedValueOnce({
        ...(await window.rakazoDesktop!.update.state()),
        phase: "error",
        message: "Update could not be installed",
      });
    await render();
    // The notice is a toast, which mounts and leaves on the toaster's own timers.
    const notice = () => document.querySelector('[aria-label="Desktop update"]');
    const later = () =>
      [...notice()!.querySelectorAll("button")].find((button) => button.textContent === "Later")!;
    await vi.waitFor(() => expect(notice()).not.toBeNull());
    await act(async () => later().click());
    await vi.waitFor(() => expect(notice()).toBeNull());
    await act(async () =>
      document.querySelector<HTMLButtonElement>('[aria-label="Install update"]')!.click(),
    );
    await vi.waitFor(() =>
      expect(notice()?.querySelector('[role="status"]')?.textContent).toBe(
        failure === "throw"
          ? "Could not complete the update. Try again."
          : "Update could not be installed",
      ),
    );
    await act(async () => later().click());
    await vi.waitFor(() => expect(notice()).toBeNull());
  },
);
it("reopens the toast when a repeated install retry fails with the same message", async () => {
  const install = bridge("ready");
  const failed = {
    ...(await window.rakazoDesktop!.update.state()),
    phase: "ready" as const,
    message: "Update could not be installed",
  };
  install.mockResolvedValue(failed);
  await render();
  const notice = () => document.querySelector('[aria-label="Desktop update"]');
  const later = () =>
    [...notice()!.querySelectorAll("button")].find((button) => button.textContent === "Later")!;
  await vi.waitFor(() => expect(notice()).not.toBeNull());
  await act(async () => later().click());
  await vi.waitFor(() => expect(notice()).toBeNull());
  await act(async () =>
    document.querySelector<HTMLButtonElement>('[aria-label="Install update"]')!.click(),
  );
  await vi.waitFor(() =>
    expect(notice()?.querySelector('[role="status"]')?.textContent).toBe(
      "Update could not be installed",
    ),
  );
  await act(async () => later().click());
  await vi.waitFor(() => expect(notice()).toBeNull());
  await act(async () =>
    document.querySelector<HTMLButtonElement>('[aria-label="Install update"]')!.click(),
  );
  await vi.waitFor(() =>
    expect(notice()?.querySelector('[role="status"]')?.textContent).toBe(
      "Update could not be installed",
    ),
  );
});

it.each([
  [-20, 0],
  [21, 0],
  [22, 1],
  [40, 2],
  [57, 2],
  [58, 3],
  [200, 3],
])("fits marks into %ipx without consuming label or padding space", (width, count) => {
  expect(sidebarMarkCount(width)).toBe(count);
});

it("keeps at most three marks with the same tile and a missing-logo fallback", async () => {
  await render("Demo User", undefined, undefined, undefined, [
    { name: "Gmail", logo: "https://example.test/gmail.svg" },
    { name: "Notion" },
    { name: "GitHub", logo: "https://example.test/github.svg" },
    { name: "Slack" },
  ]);
  const tiles = [...host.querySelectorAll('span[aria-hidden="true"] > span')];
  expect(tiles).toHaveLength(3);
  expect(tiles[1]!.textContent).toBe("N");
});

const personal = {
  id: "org-personal",
  name: "Personal",
  defaultSpaceId: "s1",
  spaceIds: ["s1"],
  canManage: true,
  role: "owner" as const,
  memberCount: 1,
};
const work = {
  id: "org-work",
  name: "Work",
  defaultSpaceId: "s2",
  spaceIds: ["s2"],
  canManage: true,
  role: "owner" as const,
  memberCount: 1,
};

async function renderOrganizations(
  organizations: (typeof personal)[],
  onSwitchOrganization = vi.fn(),
  onCreateOrganization = vi.fn(),
) {
  await act(async () =>
    root.render(
      <DesktopUpdatesProvider>
        <SidebarFooter
          name="Demo User"
          initials="DU"
          email="account@rakazo.test"
          open
          onOpenChange={() => {}}
          onIntegrations={() => {}}
          onSkills={() => {}}
          onArtifacts={() => {}}
          onSettings={() => {}}
          onLogOut={() => {}}
          signingOut={false}
          logOutError={null}
          organizations={organizations}
          activeOrganizationId="org-personal"
          onSwitchOrganization={onSwitchOrganization}
          onCreateOrganization={onCreateOrganization}
        />
      </DesktopUpdatesProvider>,
    ),
  );
  return [...document.querySelector('[data-slot="popover-content"]')!.querySelectorAll("button")];
}

async function openOrganizations() {
  await act(async () =>
    (document.querySelector('[data-testid="organization-menu-trigger"]') as HTMLElement).click(),
  );
  const menus = document.querySelectorAll('[data-slot="popover-content"]');
  return [...menus[menus.length - 1]!.querySelectorAll("button")];
}

it("shows the active organization as one row, even when it is the only one", async () => {
  const rows = await renderOrganizations([personal]);
  expect(rows.map((row) => row.textContent).slice(0, 2)).toEqual(["Personal", "Settings"]);
});

it("lists organizations in a submenu with the active one checked, then New organization", async () => {
  const onSwitch = vi.fn();
  const onCreate = vi.fn();
  const rows = await renderOrganizations([personal, work], onSwitch, onCreate);
  expect(rows.map((row) => row.textContent).slice(0, 2)).toEqual(["Personal", "Settings"]);
  const items = await openOrganizations();
  expect(items.map((item) => item.textContent)).toEqual(["Personal", "Work", "New organization"]);
  expect(items[0]!.getAttribute("aria-current")).toBe("true");
  expect(items[0]!.querySelector("svg")).not.toBeNull();
  expect(items[1]!.hasAttribute("aria-current")).toBe(false);
  expect(items[1]!.querySelector("svg")).toBeNull();
  await act(async () => items[1]!.click());
  expect(onSwitch).toHaveBeenCalledWith(work);
  await act(async () => items[2]!.click());
  expect(onCreate).toHaveBeenCalled();
});

it("switches to another signed-in account or adds one from the account row", async () => {
  const other = { id: "user-other", name: "Other", email: "other@rakazo.test", image: null };
  const onSwitchAccount = vi.fn();
  const onAddAccount = vi.fn();
  await act(async () =>
    root.render(
      <DesktopUpdatesProvider>
        <SidebarFooter
          name="Demo User"
          initials="DU"
          email="account@rakazo.test"
          open
          onOpenChange={() => {}}
          onIntegrations={() => {}}
          onSkills={() => {}}
          onArtifacts={() => {}}
          onSettings={() => {}}
          onLogOut={() => {}}
          signingOut={false}
          logOutError={null}
          accounts={[other]}
          onSwitchAccount={onSwitchAccount}
          onAddAccount={onAddAccount}
        />
      </DesktopUpdatesProvider>,
    ),
  );
  expect(document.body.textContent).toContain("Log out of all accounts");
  await act(async () =>
    (document.querySelector('[data-testid="account-menu-header"]') as HTMLElement).click(),
  );
  const menus = document.querySelectorAll('[data-slot="popover-content"]');
  const items = [...menus[menus.length - 1]!.querySelectorAll("button")];
  expect(items.map((item) => item.textContent)).toEqual([
    "Demo Useraccount@rakazo.test",
    "Otherother@rakazo.test",
    "Add another account",
  ]);
  expect(items[0]!.getAttribute("aria-current")).toBe("true");
  await act(async () => items[1]!.click());
  expect(onSwitchAccount).toHaveBeenCalledWith(other);
  await act(async () => items[2]!.click());
  expect(onAddAccount).toHaveBeenCalled();
});

it("lists the desktop app's other servers even where accounts cannot be switched", async () => {
  const onSwitchServer = vi.fn();
  const onOpenServerWindow = vi.fn();
  await act(async () =>
    root.render(
      <DesktopUpdatesProvider>
        <SidebarFooter
          name="Demo User"
          initials="DU"
          email="account@rakazo.test"
          open
          onOpenChange={() => {}}
          onIntegrations={() => {}}
          onSkills={() => {}}
          onArtifacts={() => {}}
          onSettings={() => {}}
          onLogOut={() => {}}
          signingOut={false}
          logOutError={null}
          servers={["https://rakazo.example.test"]}
          onSwitchServer={onSwitchServer}
          onOpenServerWindow={onOpenServerWindow}
        />
      </DesktopUpdatesProvider>,
    ),
  );
  await act(async () =>
    (document.querySelector('[data-testid="account-menu-header"]') as HTMLElement).click(),
  );
  const menus = document.querySelectorAll('[data-slot="popover-content"]');
  const items = [...menus[menus.length - 1]!.querySelectorAll("button")];
  expect(items.map((item) => item.textContent)).toEqual([
    "Demo Useraccount@rakazo.test",
    "rakazo.example.test",
    "",
  ]);
  await act(async () => items[2]!.click());
  expect(onOpenServerWindow).toHaveBeenCalledWith("https://rakazo.example.test");
  expect(onSwitchServer).not.toHaveBeenCalled();
  await act(async () => items[1]!.click());
  expect(onSwitchServer).toHaveBeenCalledWith("https://rakazo.example.test");
});

it("ends with Quit and stop bots where the desktop app offers it", async () => {
  const onQuitAndStopBots = vi.fn();
  await act(async () =>
    root.render(
      <DesktopUpdatesProvider>
        <SidebarFooter
          name="Demo User"
          initials="DU"
          open
          onOpenChange={() => {}}
          onIntegrations={() => {}}
          onSkills={() => {}}
          onArtifacts={() => {}}
          onSettings={() => {}}
          onLogOut={() => {}}
          signingOut={false}
          logOutError={null}
          onQuitAndStopBots={onQuitAndStopBots}
        />
      </DesktopUpdatesProvider>,
    ),
  );
  const items = [...document.querySelectorAll('[data-slot="popover-content"] button')];
  expect(items.slice(-2).map((item) => item.textContent)).toEqual([
    "Log out",
    "Quit and stop bots",
  ]);
  await act(async () => (items.at(-1) as HTMLElement).click());
  expect(onQuitAndStopBots).toHaveBeenCalledOnce();
});
