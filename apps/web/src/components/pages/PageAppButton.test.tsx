// @vitest-environment ctrl-dom
import { flush } from "@rakazo/core/test-async";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { PageAppButton } from "./PageAppButton";

vi.mock("../../lib/pages/page-app-icon", () => ({
  pageAppIconSvg: async () => "<svg/>",
  pageAppIconPngs: async () => {
    throw new Error("Could not draw the icon.");
  },
  svgDataUrl: () => "data:image/svg+xml,",
}));

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

it("opens the install dialog again without the last attempt's failure", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("rakazoDesktop", {
    pageApps: { installed: async () => [], install: vi.fn(), open: vi.fn() },
  });
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const page = { id: "page-1", title: "Plan", icon: null, iconColor: null, abilities: [] };
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <PageAppButton page={page} />
      </QueryClientProvider>,
    ),
  );
  await act(flush);
  const button = (name: string) =>
    [...document.querySelectorAll("button")].find(
      (each) => each.textContent === name || each.getAttribute("aria-label") === name,
    );
  const failure = () => document.querySelector('[role="alert"]');

  await act(async () => button("Install as desktop app")?.click());
  await act(async () => button("Install")?.click());
  await act(flush);
  expect(failure()?.textContent).toBe("Couldn't install this app. Try again.");

  await act(async () => button("Cancel")?.click());
  await act(flush);
  expect(button("Install")).toBeUndefined();
  await act(async () => button("Install as desktop app")?.click());
  expect(button("Install")).toBeDefined();
  expect(failure()).toBeNull();
  await act(async () => root.unmount());
});
