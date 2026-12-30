// @vitest-environment ctrl-dom
import { spaceAvailabilityGeneration } from "@rakazo/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import PageAppPage from "./PageAppPage";

vi.mock("../lib/pages/pages", () => ({
  askPageBot: async () => null,
  pageAskChat: () => null,
  useReviewedPageContent: () => undefined,
  usePageLists: () => undefined,
  usePageSourceReader: () => undefined,
  usePageDocument: () => ({ document: "<p>page</p>", failed: false, retry: () => undefined }),
}));
vi.mock("../lib/pages/page-state", () => ({
  usePageStateSaver: () => ({ save: () => undefined, failed: false }),
}));
async function* subscribe(_input: unknown, { signal }: { signal: AbortSignal }) {
  if (read.revoked) throw Object.assign(new Error("revoked"), { status: 401 });
  yield { type: "organizations" };
  if (!signal.aborted)
    await new Promise<void>((resolve) =>
      signal.addEventListener("abort", () => resolve(), { once: true }),
    );
}
const read = vi.hoisted(() => ({ fails: false, revoked: false, paused: false }));
vi.mock("../lib/query/query", () => ({
  useSpaceQueries: () => ({
    notifications: { subscribe: { call: subscribe } },
    pages: {
      get: {
        queryOptions: ({ input }: { input: { pageId: string } }) => ({
          queryKey: ["page", input.pageId],
          queryFn: async () => {
            if (read.paused) {
              read.paused = false;
              throw Object.assign(new Error("paused"), { code: "SPACE_PAUSED" });
            }
            if (read.revoked) throw Object.assign(new Error("revoked"), { code: "UNAUTHORIZED" });
            if (read.fails) throw Object.assign(new Error("gone"), { code: "NOT_FOUND" });
            return { id: input.pageId, title: "Trip plan", abilities: [] };
          },
        }),
      },
    },
  }),
}));
vi.mock("../components/pages/PageFrame", () => ({
  PageFrame: ({ title }: { title: string }) => createElement("h1", {}, title),
}));

let container: HTMLDivElement;
let root: Root;
let client: QueryClient;
beforeEach(() => {
  read.fails = read.paused = read.revoked = false;
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  document.head.innerHTML =
    '<link rel="manifest" href="/site.webmanifest"><link rel="apple-touch-icon" href="/apple-touch-icon.png">';
  document.title = "Rakazo";
  container = document.createElement("div");
  root = createRoot(container);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

async function open(path: string, title = "Trip plan") {
  await act(async () =>
    root.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(
          MemoryRouter,
          { initialEntries: [path] },
          createElement(
            Routes,
            {},
            createElement(Route, { path: "/page/:pageId", element: createElement(PageAppPage) }),
          ),
        ),
      ),
    ),
  );
  await vi.waitFor(() => expect(document.title).toBe(title));
}

it("installs as the page itself, and gives Rakazo its manifest back on leaving", async () => {
  await open("/page/p1?space=s1");
  const manifest = document.head.querySelector('link[rel="manifest"]');
  expect(manifest?.getAttribute("href")).toBe("/api/v1/pages/p1/app.webmanifest?space=s1");
  expect(manifest?.getAttribute("crossorigin")).toBe("use-credentials");
  expect(document.head.querySelector('link[rel="apple-touch-icon"]')?.getAttribute("href")).toBe(
    "/api/v1/pages/p1/app-icon/180.png?space=s1",
  );
  expect(document.title).toBe("Trip plan");
  expect(container.querySelector("h1")?.textContent).toBe("Trip plan");

  act(() => root.unmount());
  expect(manifest?.getAttribute("href")).toBe("/site.webmanifest");
  expect(manifest?.hasAttribute("crossorigin")).toBe(false);
  expect(document.title).toBe("Rakazo");
});

it("offers Install once the browser can install the page", async () => {
  await open("/page/p1");
  expect(container.querySelector("button")).toBeNull();
  const prompt = vi.fn(async () => undefined);
  await act(async () => {
    window.dispatchEvent(Object.assign(new Event("beforeinstallprompt"), { prompt }));
  });
  const install = container.querySelector("button");
  expect(install?.textContent).toBe("Install");
  await act(async () => install?.click());
  expect(prompt).toHaveBeenCalledOnce();
  expect(container.querySelector("button")).toBeNull();
  act(() => root.unmount());
});

it("stops waiting for a paused page when its subscription loses access", async () => {
  read.paused = read.revoked = true;
  await open("/page/p1?space=s1", "Rakazo");
  await vi.waitFor(() =>
    expect(container.querySelector('[role="alert"] h2')?.textContent).toBe(
      "This page isn't available",
    ),
  );
  act(() => root.unmount());
});

it("says the page is gone when a refresh finds it deleted", async () => {
  await open("/page/p1");
  read.fails = true;
  await act(async () => {
    await client.refetchQueries();
  });
  await vi.waitFor(() =>
    expect(container.querySelector('[role="alert"] h2')?.textContent).toBe(
      "This page isn't available",
    ),
  );
  act(() => root.unmount());
});

it("wakes paused sources when the standalone page receives an organization change", async () => {
  const before = spaceAvailabilityGeneration();
  await open("/page/p1?space=s1");
  expect(spaceAvailabilityGeneration()).toBeGreaterThan(before);
  act(() => root.unmount());
});
