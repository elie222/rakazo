// @vitest-environment ctrl-dom
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import type { RakazoDesktop, WorkspaceAppDescriptor } from "@rakazo/contracts";
import { WORKSPACE_APPS } from "@rakazo/contracts";
import { TooltipProvider } from "@rakazo/ui-web";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { appRailLabelsPreference } from "../../lib/preferences/app-rail-labels-pref";
import type { Organization } from "../../lib/spaces/organizations";
import { AppRailLayout, isWideAppRail } from "./app-rail";
import { SidebarHeader } from "./sidebar/sidebar-header";

const organizations = vi.hoisted(() => ({
  list: [] as Organization[],
  switchOrganization: vi.fn(),
}));
vi.mock("../../lib/spaces/organizations", () => ({
  useOrganizations: () => ({
    organizations: organizations.list,
    activeOrganizationId: organizations.list[0]?.id ?? null,
  }),
  switchOrganization: organizations.switchOrganization,
}));
vi.mock("../../lib/query/query", () => ({ useQueryUserId: () => "user-1" }));

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  i18n.load("en", {});
  i18n.activate("en");
  organizations.list = [];
  localStorage.clear();
  appRailLabelsPreference.set("icons");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  delete window.rakazoDesktop;
  vi.useRealTimers();
});

const noop = () => undefined;
const collapsedSidebarHeader = (
  <SidebarHeader
    mini
    createMenuOpen={false}
    setCreateMenuOpen={noop}
    activityMode={false}
    toggleActivityMode={noop}
    setBotsSidebarCollapsedPref={noop}
    bots={[]}
    setMobileSidebarOpen={noop}
    setPanel={noop}
    navigate={noop}
    openNewSection={noop}
    setNewSpaceOpen={noop}
    openAgentImport={noop}
    setCreateBotOpen={noop}
  />
);

async function render(path: string, apps: readonly WorkspaceAppDescriptor[]) {
  await act(async () =>
    root.render(
      <I18nProvider i18n={i18n}>
        <TooltipProvider delay={500}>
          <MemoryRouter key={path} initialEntries={[path]}>
            <Routes>
              <Route element={<AppRailLayout apps={apps} />}>
                <Route path="/app" element={<p>chats</p>} />
                <Route path="/app/collapsed" element={collapsedSidebarHeader} />
                <Route path="/app/mail" element={<p>mail</p>} />
                <Route path="/app/calendar" element={<p>calendar</p>} />
                <Route path="/app/board" element={<p>board</p>} />
                <Route path="/app/collections" element={<p>collections</p>} />
                <Route path="/app/collections/:id" element={<p>collection</p>} />
              </Route>
            </Routes>
          </MemoryRouter>
        </TooltipProvider>
      </I18nProvider>,
    ),
  );
}

function current() {
  return host
    .querySelector('[data-testid="app-rail"] [aria-current="page"]')
    ?.getAttribute("aria-label");
}

it("marks the section on screen", async () => {
  await render("/app", WORKSPACE_APPS);
  expect(host.textContent).toContain("chats");
  expect(current()).toBe("Chats");
  await render("/app/mail", WORKSPACE_APPS);
  expect(host.textContent).toContain("mail");
  expect(current()).toBe("Mail");
  await render("/app/calendar", WORKSPACE_APPS);
  expect(host.textContent).toContain("calendar");
  expect(current()).toBe("Calendar");
  await render("/app/calendar/", WORKSPACE_APPS);
  expect(current()).toBe("Calendar");
  await render("/app/collections/col-1", WORKSPACE_APPS);
  expect(host.textContent).toContain("collection");
  expect(current()).toBe("Lists");
});

it("leaves the page alone when no workspace app is enabled", async () => {
  await render("/app", []);
  expect(host.textContent).toContain("chats");
  expect(host.querySelector('[data-testid="app-rail"]')).toBeNull();
});

function organization(id: string, name: string, hasUnread: boolean): Organization {
  return {
    id,
    name,
    defaultSpaceId: `${id}-space`,
    spaceIds: [`${id}-space`],
    canManage: true,
    role: "owner",
    memberCount: 1,
    hasUnread,
  };
}

it("switches between organizations, marking unread chats in the others", async () => {
  organizations.list = [organization("home", "Home", true), organization("work", "Work", true)];
  await render("/app", []);
  const rail = host.querySelector('[data-testid="app-rail"]')!;
  expect(rail.textContent).not.toContain("Chats");
  const [home, work] = [...rail.querySelectorAll("button")];
  expect(home?.getAttribute("aria-current")).toBe("true");
  expect(home?.querySelector("[data-organization-unread-dot]")).toBeNull();
  expect(work?.textContent).toContain("Work (unread)");
  await act(async () => work?.click());
  expect(organizations.switchOrganization).toHaveBeenCalledWith(
    "user-1",
    organizations.list[1],
    undefined,
  );
});

it.each([
  ["in a browser", undefined],
  ["with a native Windows frame", { platform: "win32", nativeWindowFrame: true } as RakazoDesktop],
] as const)("aligns the top of the rail with the sidebar %s", async (_surface, desktop) => {
  window.rakazoDesktop = desktop;
  await render("/app", WORKSPACE_APPS);
  const rail = host.querySelector('[data-testid="app-rail"]')!;
  expect(rail.classList).toContain("w-13");
  expect(rail.classList).toContain("pt-2");
  expect(rail.classList).not.toContain("pt-5");
  const chats = rail.querySelector('a[aria-label="Chats"]')!;
  expect(chats.classList).toContain("size-9");
  expect(chats.classList).toContain("rounded-lg");
  expect(chats.classList).not.toContain("size-12");
});

it("clears the macOS window controls at the top of the narrow rail", async () => {
  window.rakazoDesktop = { platform: "darwin" } as RakazoDesktop;
  expect(isWideAppRail()).toBe(false);
  await render("/app", WORKSPACE_APPS);
  const rail = host.querySelector('[data-testid="app-rail"]')!;
  expect(rail.classList).toContain("w-13");
  expect(rail.classList).toContain("pt-5");
  const spacer = rail.querySelector<HTMLDivElement>('div.app-drag[aria-hidden="true"]');
  expect(spacer).not.toBeNull();
  expect(spacer?.style.width).toBe("");
});

it("widens the rail to fit frameless desktop window controls", async () => {
  window.rakazoDesktop = { platform: "linux" } as RakazoDesktop;
  expect(isWideAppRail()).toBe(true);
  await render("/app", WORKSPACE_APPS);
  const rail = host.querySelector('[data-testid="app-rail"]')!;
  expect(rail.classList).toContain("w-18");
  expect(rail.classList).toContain("pt-5");
  expect(rail.querySelectorAll("button")).toHaveLength(3);
});

it("starts the collapsed bots sidebar level with the rail's first tile below the macOS window controls", async () => {
  window.rakazoDesktop = { platform: "darwin" } as RakazoDesktop;
  await render("/app/collapsed", WORKSPACE_APPS);
  const header = host
    .querySelector('[data-testid="restore-bots-sidebar"]')!
    .closest("div.app-drag")!;
  expect(header.classList).toContain("pt-10");
});

it("shows rail tooltips promptly without waiting for the app-wide delay", async () => {
  vi.useFakeTimers();
  await render("/app/board", WORKSPACE_APPS);
  const calendar = host.querySelector('[data-testid="app-rail"] a[aria-label="Calendar"]')!;
  await act(async () => {
    calendar.dispatchEvent(new MouseEvent("pointerenter", { bubbles: true }));
    calendar.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
    calendar.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
  });
  expect(document.querySelector('[data-slot="tooltip-content"]')).toBeNull();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(100);
  });
  expect(document.querySelector('[data-slot="tooltip-content"]')?.textContent).toBe("Calendar");
});

it("shows vertical section names and marks the current one", async () => {
  appRailLabelsPreference.set("vertical");
  await render("/app/calendar", WORKSPACE_APPS);
  const rail = host.querySelector('[data-testid="app-rail"]')!;
  expect(rail.textContent).toContain("Chats");
  expect(rail.textContent).toContain("Mail");
  expect(rail.textContent).toContain("Calendar");
  expect(rail.textContent).toContain("Lists");
  expect(current()).toBe("Calendar");
});

it("falls back to icons when vertical labels cannot fit", async () => {
  const clientHeight = Object.getOwnPropertyDescriptor(Element.prototype, "clientHeight")!;
  const scrollHeight = Object.getOwnPropertyDescriptor(Element.prototype, "scrollHeight")!;
  Object.defineProperty(Element.prototype, "clientHeight", {
    configurable: true,
    get() {
      return this.getAttribute("data-testid") === "app-rail" ? 64 : clientHeight.get!.call(this);
    },
  });
  Object.defineProperty(Element.prototype, "scrollHeight", {
    configurable: true,
    get() {
      return this.getAttribute("data-testid") === "app-rail" ? 480 : scrollHeight.get!.call(this);
    },
  });
  try {
    appRailLabelsPreference.set("vertical");
    await render("/app/calendar", WORKSPACE_APPS);
    const rail = host.querySelector('[data-testid="app-rail"]')!;
    expect(rail.textContent).not.toContain("Calendar");
    expect(rail.querySelector("svg")).not.toBeNull();
    expect(current()).toBe("Calendar");
  } finally {
    Object.defineProperty(Element.prototype, "clientHeight", clientHeight);
    Object.defineProperty(Element.prototype, "scrollHeight", scrollHeight);
  }
});

it("falls back to icons when a shorter window makes vertical labels overflow", async () => {
  const clientHeight = Object.getOwnPropertyDescriptor(Element.prototype, "clientHeight")!;
  const scrollHeight = Object.getOwnPropertyDescriptor(Element.prototype, "scrollHeight")!;
  const previousObserver = globalThis.ResizeObserver;
  let railHeight = 480;
  let notifyResize: (() => void) | undefined;
  Object.defineProperty(Element.prototype, "clientHeight", {
    configurable: true,
    get() {
      return this.getAttribute("data-testid") === "app-rail"
        ? railHeight
        : clientHeight.get!.call(this);
    },
  });
  Object.defineProperty(Element.prototype, "scrollHeight", {
    configurable: true,
    get() {
      return this.getAttribute("data-testid") === "app-rail" ? 240 : scrollHeight.get!.call(this);
    },
  });
  globalThis.ResizeObserver = class {
    constructor(callback: ResizeObserverCallback) {
      notifyResize = () => callback([] as unknown as ResizeObserverEntry[], this);
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  } as typeof ResizeObserver;
  try {
    appRailLabelsPreference.set("vertical");
    await render("/app/calendar", WORKSPACE_APPS);
    const rail = host.querySelector('[data-testid="app-rail"]')!;
    expect(rail.textContent).toContain("Calendar");
    railHeight = 64;
    await act(async () => notifyResize?.());
    expect(rail.textContent).not.toContain("Calendar");
    expect(rail.querySelector("svg")).not.toBeNull();
    expect(current()).toBe("Calendar");
  } finally {
    globalThis.ResizeObserver = previousObserver;
    Object.defineProperty(Element.prototype, "clientHeight", clientHeight);
    Object.defineProperty(Element.prototype, "scrollHeight", scrollHeight);
  }
});
