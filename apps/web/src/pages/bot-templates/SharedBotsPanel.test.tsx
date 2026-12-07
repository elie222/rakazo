// @vitest-environment jsdom
import type { BotTemplateShare } from "@rakazo/contracts";
import { flush } from "@rakazo/core/test-async";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  shares: vi.fn(),
  review: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock("../../lib/query/rpc", () => {
  const rpc = { bots: { reviewTemplateShare: api.review } };
  return { rpc, rpcForSpace: () => rpc, createSpaceRpc: () => rpc, selectedSpaceId: () => null };
});
vi.mock("../../lib/query/query", async (importOriginal) => ({
  ...(await importOriginal<typeof Query>()),
  useSpaceQueries: () => ({
    bots: {
      templateShares: {
        key: () => ["templateShares"],
        queryOptions: ({ input }: { input: { status: string } }) => ({
          queryKey: ["templateShares", input.status],
          queryFn: () => api.shares(input),
        }),
      },
      templates: { key: () => ["templates"] },
    },
  }),
}));
vi.mock("../../lib/query/user-error", () => ({
  errorDetails: (error: unknown, fallback: string) => ({
    title: error instanceof Error ? error.message : fallback,
  }),
  errorText: (error: unknown, fallback: string) =>
    error instanceof Error ? error.message : fallback,
}));
vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({
    t: (strings: TemplateStringsArray, ...values: unknown[]) =>
      strings.reduce((text, part, index) => `${text}${values[index - 1] ?? ""}${part}`),
    i18n: { locale: "en" },
  }),
  Trans: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@rakazo/ui-web", () => {
  const Pass = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    Button: ({
      variant: _variant,
      size: _size,
      ...props
    }: ComponentProps<"button"> & { variant?: string; size?: string }) => (
      <button type="button" {...props} />
    ),
    Dialog: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? <div role="dialog">{children}</div> : null,
    DialogContent: Pass,
    DialogFooter: Pass,
    DialogHeader: Pass,
    DialogTitle: Pass,
    Disclosure: ({ summary, children }: { summary: ReactNode; children: ReactNode }) => (
      <div>
        {summary}
        {children}
      </div>
    ),
    SectionHeading: ({ children, className }: { children?: ReactNode; className?: string }) => (
      <h3 className={className}>{children}</h3>
    ),
    Spinner: () => <span role="status" />,
    Tabs: Pass,
    TabsList: Pass,
    TabsTrigger: Pass,
    Textarea: (props: ComponentProps<"textarea">) => <textarea {...props} />,
    toast: { error: api.toastError },
  };
});

import type * as Query from "../../lib/query/query";
import { SharedBotsPanel } from "./SharedBotsPanel";

const share: BotTemplateShare = {
  id: "share-1",
  status: "pending",
  reason: null,
  createdAt: "2026-10-01T00:00:00.000Z",
  template: {
    name: "Digest bot",
    summary:
      "Full summary visible without truncation so reviewers can verify every single word submitted.",
    sample: "<!-- hidden-sample-html --> ![tracker](https://tracker.example/pixel.png)",
    description: "<!-- hidden-desc -->",
    instructions: "Read notes <!-- hidden-instruction --> and visit [site](https://site.example).",
    skills: [
      {
        name: "Standup",
        description: "<!-- hidden-skill-desc -->",
        body: "<!-- hidden-skill-body -->",
      },
    ],
    routines: [
      {
        name: "Morning",
        prompt: "<!-- hidden-routine-prompt -->",
        crons: ["0 9 * * *"],
      },
    ],
    apps: [],
  },
};

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  api.shares.mockReset().mockResolvedValue([share]);
  api.review.mockReset().mockResolvedValue({ ...share, status: "approved" });
  api.toastError.mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <SharedBotsPanel />
      </QueryClientProvider>,
    );
  });
  await act(flush);
  expect(container.querySelector('[data-testid="bot-template-share"]')).not.toBeNull();
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("shows the full summary and renders submitted text verbatim without Markdown images or links", () => {
  const row = container.querySelector('[data-testid="bot-template-share"]')!;
  const summaryEl = [...row.querySelectorAll("p")].find((p) =>
    p.textContent?.includes("Full summary visible without truncation"),
  );
  expect(summaryEl?.className).not.toContain("truncate");
  expect(row.textContent).toContain("<!-- hidden-sample-html -->");
  expect(row.textContent).toContain("![tracker](https://tracker.example/pixel.png)");
  expect(row.textContent).toContain("<!-- hidden-desc -->");
  expect(row.textContent).toContain("<!-- hidden-instruction -->");
  expect(row.textContent).toContain("[site](https://site.example)");
  expect(row.textContent).toContain("<!-- hidden-skill-desc -->");
  expect(row.textContent).toContain("<!-- hidden-skill-body -->");
  expect(row.textContent).toContain("<!-- hidden-routine-prompt -->");
  expect(row.querySelector("img")).toBeNull();
  expect(row.querySelector("a")).toBeNull();
});
