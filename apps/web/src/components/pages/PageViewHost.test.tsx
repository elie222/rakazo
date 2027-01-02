// @vitest-environment ctrl-dom

import { PAGE_PRIVATE_ERROR_CODE } from "@rakazo/contracts";
import { flush } from "@rakazo/core/test-async";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { createPageSession, PagesProvider } from "../../lib/pages/pages";
import { PageNotice } from "./PageNotice";
import PageReviewHost from "./PageReviewHost";
import { PageViewHost } from "./PageViewHost";

const pageRead = vi.hoisted(() => ({
  isOwner: undefined as boolean | undefined,
  error: null as unknown,
}));

vi.mock("../../lib/query/query", () => ({
  useSave: () => ({ pending: false, error: null, run: vi.fn() }),
  useSpaceQueries: () => ({
    notifications: { subscribe: { call: () => new Promise(() => {}) } },
    pins: {
      list: { key: () => ["pins"] },
    },
    pageReviews: {
      list: {
        infiniteOptions: (options: object) => ({
          ...options,
          queryKey: ["shared-pages"],
          queryFn: async ({ pageParam }: { pageParam: string | null }) => ({
            items: [{ id: pageParam ?? "p1", title: pageParam ? "Older" : "Updated" }],
            nextCursor: pageParam ? null : "older",
          }),
        }),
      },
      grants: { key: () => ["grants"] },
      get: {
        queryOptions: ({ input }: { input: { pageId: string } }) => ({
          queryKey: ["page-review", input],
          queryFn: async () => ({
            id: input.pageId,
            title: "Plan",
            code: "",
            images: {},
            version: 1,
            currentVersion: 1,
            owner: true,
            canComment: true,
          }),
        }),
      },
      state: { queryOptions: () => ({ queryKey: ["state"], queryFn: async () => ({}) }) },
    },
    pages: {
      chatPins: { key: () => ["chatPins"] },
      list: { key: () => ["pages"] },
      get: {
        queryKey: () => ["page"],
        // Like the server: the link only when asked for.
        queryOptions: ({ input }: { input: { pageId: string; link?: true } }) => ({
          queryKey: ["page", input],
          queryFn: async () => {
            if (pageRead.error) throw pageRead.error;
            return {
              id: "p1",
              title: "Plan",
              code: "",
              version: 1,
              pinned: false,
              abilities: [],
              owner: { name: "" },
              visibility: "link",
              isOwner: pageRead.isOwner,
              shareUrl: input.link === true ? "https://rakazo.example/p/1" : null,
            };
          },
        }),
      },
    },
  }),
}));
vi.mock("./PageView", () => ({
  PageView: ({
    composer,
    notice,
    share,
  }: {
    composer: ReactNode;
    notice?: ReactNode;
    share: ReactNode;
  }) => (
    <div>
      {notice}
      {share}
      {composer}
    </div>
  ),
}));

afterEach(() => {
  pageRead.isOwner = undefined;
  pageRead.error = null;
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

it("docks the chat's composer over a tablet's page sheet, so its reply goes to the page", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // A touch tablet: coarse pointer and at least 900px wide.
  vi.stubGlobal("matchMedia", () => ({
    matches: true,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal("fetch", async () => new Response(""));
  const session = createPageSession();
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter initialEntries={["/app/bot-1?page=p1"]}>
          <PagesProvider value={{ open: () => {}, session }}>
            <PageViewHost />
          </PagesProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  );
  await act(async () => {
    await vi.dynamicImportSettled();
  });
  await act(flush);
  expect(session.dock.get().node).not.toBeNull();
  const card = {
    id: "m1",
    blocks: [{ kind: "page" as const, pageId: "p1", version: 1, title: "Plan" }],
  };
  expect(session.send("mark task 3 done", [card])).toEqual({
    text: "mark task 3 done",
    replyToMessageId: "m1",
  });
  root.unmount();
});

it("shows the link when Share opens on a page that is already shared", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal("fetch", async () => new Response(""));
  const session = createPageSession();
  session.askShare("p1");
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter initialEntries={["/app/bot-1?page=p1"]}>
          <PagesProvider value={{ open: () => {}, session }}>
            <PageViewHost />
          </PagesProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  );
  await act(async () => {
    await vi.dynamicImportSettled();
  });
  await act(flush);
  const share = document.querySelector('[data-testid="page-share"]');
  expect(share?.textContent).toContain("Open link");
  expect(share?.querySelector("a")?.getAttribute("href")).toBe("https://rakazo.example/p/1");
  root.unmount();
});

it("hides owner controls on a shared page read by another Space member and explains unshared pages", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({
    matches: true,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal("fetch", async () => new Response(""));
  pageRead.isOwner = false;
  const session = createPageSession();
  session.askShare("p1");
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/app/bot-1?page=p1"]}>
          <PagesProvider value={{ open: () => {}, session }}>
            <PageViewHost />
          </PagesProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  );
  await act(async () => {
    await vi.dynamicImportSettled();
  });
  await act(flush);
  expect(document.querySelector('[data-testid="page-share"]')).toBeNull();
  expect(document.querySelector('[aria-label="Pin page"]')).toBeNull();
  expect(session.dock.get().node).toBeNull();

  // Revoking access while the page is open replaces it with the private notice immediately.
  pageRead.error = Object.assign(new Error("Forbidden"), { code: PAGE_PRIVATE_ERROR_CODE });
  await act(async () => {
    await client.invalidateQueries({ queryKey: ["page"] });
    await flush();
  });
  expect(document.querySelector('[role="alert"]')?.textContent).toContain(
    "This page isn't shared with you",
  );
  act(() => root.unmount());
});

it("announces why a page is not showing", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () =>
    root.render(<PageNotice title="This page couldn't load" detail="Check your connection." />),
  );
  expect(document.querySelector('[role="alert"]')?.textContent).toContain(
    "This page couldn't load",
  );
  root.unmount();
});

it("keeps the shared page refresh when Show more is clicked as it starts", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const client = new QueryClient();
  const queryKey = ["shared-pages"];
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={["/review"]}>
            <PageReviewHost />
          </MemoryRouter>
        </QueryClientProvider>,
      ),
    );
    await act(flush);
    await act(async () => {
      client.setQueryData(queryKey, {
        pages: [{ items: [{ id: "p1", title: "Previous" }], nextCursor: "older" }],
        pageParams: [null],
      });
    });
    await act(flush);
    const more = Array.from(document.querySelectorAll("button")).find(
      (button) => button.textContent === "Show more",
    );
    if (!more) throw new Error("Missing Show more button");
    await act(async () => {
      const refresh = client.invalidateQueries({ queryKey });
      more.click();
      await refresh;
      await flush();
    });
    expect(document.body.textContent).toContain("Updated");
  } finally {
    await act(async () => root.unmount());
    client.clear();
  }
});
