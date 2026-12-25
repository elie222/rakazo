// @vitest-environment jsdom
import { flush } from "@rakazo/core/test-async";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readSharedPage, readSharedPageImage, SharedPagePage } from "./SharedPage";

vi.mock("../lib/pages/pages", () => ({
  usePageContent: () => undefined,
  usePageDocument: () => ({ document: null, failed: false, retry: () => undefined }),
}));
vi.mock("../components/pages/PublicPageShell", () => ({
  PublicPageShell: ({ title }: { title: string }) => createElement("h1", {}, title),
}));

async function settle() {
  for (let tick = 0; tick < 10; tick++) {
    await act(flush);
  }
}

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

it("keeps the page being read when a background refresh fails", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const client = new QueryClient();
  const token = "a".repeat(43);
  fetch.mockResolvedValueOnce(new Response(JSON.stringify({ title: "Plan", code: "" })));
  await act(async () =>
    root.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(
          MemoryRouter,
          { initialEntries: [`/p/plan-${token}`] },
          createElement(
            Routes,
            {},
            createElement(Route, { path: "/p/:slugToken", element: createElement(SharedPagePage) }),
          ),
        ),
      ),
    ),
  );
  await settle();
  expect(container.querySelector("h1")?.textContent).toBe("Plan");

  fetch.mockResolvedValueOnce(new Response("", { status: 503 }));
  await act(async () => {
    await client.refetchQueries().catch(() => undefined);
  });
  await settle();
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(container.querySelector("h1")?.textContent).toBe("Plan");
  expect(container.querySelector('[role="alert"]')).toBeNull();
});

it("cancels response body on 404 and non-OK responses in readSharedPage", async () => {
  const cancel404 = vi.fn().mockResolvedValue(undefined);
  const cancel500 = vi.fn().mockResolvedValue(undefined);
  const fetch = vi
    .fn()
    .mockResolvedValueOnce({ status: 404, ok: false, body: { cancel: cancel404 } })
    .mockResolvedValueOnce({ status: 500, ok: false, body: { cancel: cancel500 } });
  vi.stubGlobal("fetch", fetch);

  await expect(readSharedPage("token-404")).resolves.toBeNull();
  expect(cancel404).toHaveBeenCalledTimes(1);

  await expect(readSharedPage("token-500")).rejects.toThrow("Shared page returned 500");
  expect(cancel500).toHaveBeenCalledTimes(1);
});

it("cancels response body on non-OK responses in readSharedPageImage", async () => {
  const cancel = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValueOnce({ status: 404, ok: false, body: { cancel } }),
  );

  await expect(readSharedPageImage("token-1", "img-1")).rejects.toMatchObject({
    message: "Shared page image returned 404",
    status: 404,
  });
  expect(cancel).toHaveBeenCalledTimes(1);
});
