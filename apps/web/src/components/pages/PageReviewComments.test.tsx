// @vitest-environment ctrl-dom
import { i18n } from "@lingui/core";
import { flush } from "@rakazo/core/test-async";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PageReviewComments } from "./PageReviewComments";

const commentCreatedAt = "2026-12-07T10:30:00.000Z";

const comment = {
  id: "comment-1",
  pageId: "page-1",
  version: 1,
  section: "Overview",
  sectionOccurrence: 0,
  author: "Alex",
  body: "Looks good",
  createdAt: commentCreatedAt,
  resolvedAt: null,
  revisionRequest: null,
};

vi.mock("../../lib/query/query", () => ({
  useSpaceQueries: () => ({
    pageReviews: {
      get: { key: () => ["pageReviews", "get"] },
      comments: {
        key: () => ["pageReviews", "comments"],
        infiniteOptions: () => ({
          queryKey: ["pageReviews", "comments", "page-1"],
          queryFn: async ({ pageParam }: { pageParam: string | null }) => {
            if (pageParam) return { items: [], nextCursor: null };
            return {
              items: [comment],
              nextCursor: null,
            };
          },
          initialPageParam: null,
          getNextPageParam: (page: { nextCursor: string | null }) => page.nextCursor,
        }),
      },
    },
  }),
  useSave: () => ({
    pending: false,
    error: null,
    run: vi.fn(),
  }),
}));

describe("PageReviewComments", () => {
  afterEach(() => {
    i18n.loadAndActivate({ locale: "en", messages: {} });
    vi.unstubAllGlobals();
    document.body.replaceChildren();
  });

  it("keeps fresh comments when older comments are clicked as a refresh starts", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    i18n.loadAndActivate({ locale: "en", messages: {} });
    const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
    const queryKey = ["pageReviews", "comments", "page-1"];
    queryClient.setQueryData(queryKey, {
      pages: [{ items: [{ ...comment, id: "previous", body: "Previous" }], nextCursor: "older" }],
      pageParams: [null],
    });
    const { container, root } = await mountComments(queryClient);
    try {
      const older = Array.from(container.querySelectorAll("button")).find(
        (button) => button.textContent === "Older comments",
      );
      if (!older) throw new Error("Missing older comments button");
      await act(async () => {
        const refresh = queryClient.invalidateQueries({ queryKey });
        older.click();
        await refresh;
        await flush();
      });
      expect(container.textContent).toContain("Looks good");
    } finally {
      await act(async () => root.unmount());
      queryClient.clear();
    }
  });

  it.each(["zh-CN", "zh-TW", "es"] as const)(
    "formats comment dates and tooltips in the active %s app locale",
    async (locale) => {
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      i18n.loadAndActivate({ locale, messages: {} });

      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const { container, root } = await mountComments(queryClient);
      await act(async () => {
        await flush();
      });

      const time = container.querySelector("time");
      expect(time).not.toBeNull();
      const expectedShort = new Intl.DateTimeFormat(locale, {
        month: "short",
        day: "numeric",
      }).format(new Date(commentCreatedAt));
      const expectedTitle = new Date(commentCreatedAt).toLocaleString(locale);
      expect(time?.textContent).toBe(expectedShort);
      expect(time?.getAttribute("title")).toBe(expectedTitle);

      await act(async () => {
        root.unmount();
      });
    },
  );
});

async function mountComments(queryClient: QueryClient) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <PageReviewComments
          page={{
            id: "page-1",
            title: "Plan",
            code: "",
            images: {},
            version: 1,
            currentVersion: 1,
            owner: true,
            canRequestRevision: false,
          }}
          sections={[]}
          onRevision={vi.fn()}
          onDraft={vi.fn()}
        />
      </QueryClientProvider>,
    );
  });
  return { container, root };
}
