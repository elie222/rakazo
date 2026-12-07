// @vitest-environment jsdom
import { flush } from "@rakazo/core/test-async";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PageReviewComments } from "./PageReviewComments";

const commentCreatedAt = "2026-12-07T10:30:00.000Z";
const localeState = vi.hoisted(() => ({ current: "en" }));

vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({ i18n: { locale: localeState.current }, t: String.raw }),
  Trans: ({ children }: { children: ReactNode }) => children,
}));

vi.mock("../../lib/query/query", () => ({
  useSpaceQueries: () => ({
    pageReviews: {
      get: { key: () => ["pageReviews", "get"] },
      comments: {
        key: () => ["pageReviews", "comments"],
        infiniteOptions: () => ({
          queryKey: ["pageReviews", "comments", "page-1"],
          queryFn: async () => ({
            items: [
              {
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
              },
            ],
            nextCursor: null,
          }),
          initialPageParam: null,
          getNextPageParam: () => null,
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

describe("PageReviewComments date locale", () => {
  afterEach(() => {
    localeState.current = "en";
    vi.unstubAllGlobals();
    document.body.replaceChildren();
  });

  it.each(["zh-CN", "zh-TW", "es"] as const)(
    "formats comment dates and tooltips in the active %s app locale",
    async (locale) => {
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      localeState.current = locale;

      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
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
