// @vitest-environment jsdom
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Organization } from "../../lib/spaces/organizations";
import { AppRailLayout } from "./app-rail";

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

vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({
    t: (strings: TemplateStringsArray, ...values: unknown[]) =>
      strings.reduce((text, part, index) => text + part + (values[index] ?? ""), ""),
  }),
  Trans: ({ children }: { children: ReactNode }) => children,
}));

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  i18n.load("en", {});
  i18n.activate("en");
  organizations.list = [];
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

async function render(path: string, boardEnabled: boolean) {
  await act(async () =>
    root.render(
      <I18nProvider i18n={i18n}>
        <MemoryRouter key={path} initialEntries={[path]}>
          <Routes>
            <Route element={<AppRailLayout boardEnabled={boardEnabled} />}>
              <Route path="/app" element={<p>chats</p>} />
              <Route path="/app/board" element={<p>board</p>} />
            </Route>
          </Routes>
        </MemoryRouter>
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
  await render("/app", true);
  expect(host.textContent).toContain("chats");
  expect(current()).toBe("Chats");
  await render("/app/board", true);
  expect(host.textContent).toContain("board");
  expect(current()).toBe("Board");
  await render("/app/board/", true);
  expect(current()).toBe("Board");
});

it("leaves the page alone when the board is off", async () => {
  await render("/app", false);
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
  await render("/app", false);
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
