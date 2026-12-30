// @vitest-environment ctrl-dom
import type { PluginSubmission } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  submissions: vi.fn(),
  submissionCounts: vi.fn(),
  review: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock("../../lib/query/rpc", () => {
  const rpc = { marketplace: { review: api.review } };
  return { rpc, rpcForSpace: () => rpc, createSpaceRpc: () => rpc, selectedSpaceId: () => null };
});
vi.mock("../../lib/query/query", async (importOriginal) => ({
  ...(await importOriginal<typeof Query>()),
  useSpaceQueries: () => ({
    marketplace: {
      submissions: {
        key: () => ["submissions"],
        queryOptions: ({ input }: { input: { status: string } }) => ({
          queryKey: ["submissions", input.status],
          queryFn: () => api.submissions(input),
        }),
      },
      submissionCounts: {
        key: () => ["submissionCounts"],
        queryOptions: () => ({
          queryKey: ["submissionCounts"],
          queryFn: () => api.submissionCounts(),
        }),
      },
      catalog: { key: () => ["catalog"] },
    },
  }),
}));
vi.mock("../../lib/query/user-error", () => ({
  errorText: (error: unknown, fallback: string) =>
    error instanceof Error ? error.message : fallback,
}));
vi.mock("../../components/integrations/plugin-marketplace", () => ({ PluginLogo: () => null }));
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
    Checkbox: ({
      checked,
      onCheckedChange,
      ...props
    }: Omit<ComponentProps<"input">, "type" | "onChange"> & {
      onCheckedChange?: (checked: boolean) => void;
    }) => (
      <input
        type="checkbox"
        checked={checked}
        onChange={(event) => onCheckedChange?.(event.target.checked)}
        {...props}
      />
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
    Field: Pass,
    FieldLabel: ({ htmlFor, children }: ComponentProps<"label">) => (
      <label htmlFor={htmlFor}>{children}</label>
    ),
    SectionHeading: ({
      as: Tag = "h3",
      variant: _variant,
      ...props
    }: ComponentProps<"h3"> & { as?: "h2" | "h3" | "h4"; variant?: string }) => <Tag {...props} />,
    Spinner: () => <span role="status" />,
    Tabs: Pass,
    TabsList: Pass,
    TabsTrigger: Pass,
    Textarea: (props: ComponentProps<"textarea">) => <textarea {...props} />,
    toast: { error: api.toastError },
  };
});

import type * as Query from "../../lib/query/query";
import { PluginSubmissionsPanel } from "./PluginSubmissionsPanel";

const submission: PluginSubmission = {
  id: "submission-1",
  email: "maker@example.test",
  name: "Notes",
  website: "https://notes.example.test",
  logo: "https://notes.example.test/logo.png",
  source: "https://github.com/example/notes",
  description: "Daily planning",
  testing: "Ask it to plan a day.",
  claim: null,
  status: "pending",
  reason: null,
  createdAt: "2026-10-01T00:00:00.000Z",
  reviewedAt: null,
};

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  api.submissions.mockReset().mockResolvedValue([submission]);
  api.submissionCounts.mockReset().mockResolvedValue({ pending: 1, approved: 4, rejected: 2 });
  api.review.mockReset().mockResolvedValue({ ...submission, status: "approved" });
  api.toastError.mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <PluginSubmissionsPanel />
      </QueryClientProvider>,
    );
  });
  await vi.waitFor(() => {
    if (!container.querySelector('[data-testid="plugin-submission"]')) throw new Error("Loading");
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

function button(name: string, scope: ParentNode = container) {
  const found = [...scope.querySelectorAll("button")].find(
    (node) => node.textContent?.trim() === name,
  );
  if (!found) throw new Error(`Missing button ${name}`);
  return found;
}

it("lists pending submissions with their links", () => {
  expect(api.submissions).toHaveBeenCalledWith({ status: "pending" });
  const row = container.querySelector('[data-testid="plugin-submission"]');
  expect(row?.textContent).toContain("Notes");
  expect(row?.textContent).toContain("Ask it to plan a day.");
  const links = [...(row?.querySelectorAll("a") ?? [])].map((link) => link.getAttribute("href"));
  expect(links).toEqual([submission.source, submission.website, `mailto:${submission.email}`]);
});

it("shows the page a claim is for", async () => {
  api.submissions.mockResolvedValue([
    {
      ...submission,
      source: null,
      testing: null,
      claim: "notes",
      email: "owner@notes.example.test",
    },
  ]);
  await act(async () => root.unmount());
  root = createRoot(container);
  await act(async () => {
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <PluginSubmissionsPanel />
      </QueryClientProvider>,
    );
  });
  await vi.waitFor(() => {
    if (!container.querySelector('a[href="https://rakazo.com/integrations/notes/"]'))
      throw new Error("Loading");
  });
  const row = container.querySelector('[data-testid="plugin-submission"]');
  const links = [...(row?.querySelectorAll("a") ?? [])].map((link) => link.getAttribute("href"));
  expect(links).toEqual([
    "https://rakazo.com/integrations/notes/",
    submission.website,
    "mailto:owner@notes.example.test",
  ]);
  expect(row?.textContent).not.toContain("Testing");
});

it("approves a submission once, holds both decisions meanwhile, then lists it again", async () => {
  const reviewing = deferred<PluginSubmission>();
  api.review.mockReturnValue(reviewing.promise);
  await act(async () => {
    button("Approve").click();
    button("Approve").click();
  });
  expect(api.review.mock.calls).toEqual([[{ id: submission.id, decision: "approve" }]]);
  expect(button("Approving…").disabled).toBe(true);
  expect(button("Reject").disabled).toBe(true);

  api.submissions.mockResolvedValue([]);
  api.submissionCounts.mockResolvedValue({ pending: 0, approved: 5, rejected: 2 });
  await act(async () => reviewing.resolve({ ...submission, status: "approved" }));
  await vi.waitFor(() => expect(container.textContent).toContain("No submissions"));
  expect(api.submissions).toHaveBeenCalledTimes(2);
  expect(api.submissionCounts).toHaveBeenCalledTimes(2);
});

it("shows why an approval failed and offers both decisions again", async () => {
  api.review.mockRejectedValueOnce(
    new Error("Could not preview a supported plugin from this repository"),
  );
  await act(async () => button("Approve").click());
  expect(api.toastError).toHaveBeenCalledWith(
    "Could not preview a supported plugin from this repository",
  );
  expect(button("Approve").disabled).toBe(false);
  expect(button("Reject").disabled).toBe(false);
  expect(api.submissions).toHaveBeenCalledTimes(1);
});

it("names the rejection when it fails without a reason of its own", async () => {
  api.review.mockRejectedValueOnce("offline");
  await act(async () => button("Reject").click());
  const dialog = container.querySelector('[role="dialog"]');
  if (!dialog) throw new Error("Missing reject dialog");
  const field = dialog.querySelector("textarea");
  if (!field) throw new Error("Missing reason");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
      field,
      "No manifest",
    );
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => button("Reject", dialog).click());
  expect(api.toastError).toHaveBeenCalledWith("Could not reject plugin");
  expect(container.querySelector('[role="dialog"]')).not.toBeNull();
});

it("rejects only with a reason and sends it", async () => {
  await act(async () => button("Reject").click());
  const dialog = container.querySelector('[role="dialog"]');
  if (!dialog) throw new Error("Missing reject dialog");
  const submit = button("Reject", dialog);
  expect(submit.disabled).toBe(true);
  await act(async () => submit.form?.requestSubmit());
  expect(api.review).not.toHaveBeenCalled();

  const field = dialog.querySelector("textarea");
  if (!field) throw new Error("Missing reason");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
      field,
      "  The repository has no plugin manifest.  ",
    );
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(submit.disabled).toBe(false);
  await act(async () => submit.click());
  expect(api.review).toHaveBeenCalledWith({
    id: submission.id,
    decision: "reject",
    reason: "The repository has no plugin manifest.",
  });
  expect(container.querySelector('[role="dialog"]')).toBeNull();
});

it("passes notify: false when Email submitter is unchecked", async () => {
  await act(async () => button("Reject").click());
  const dialog = container.querySelector('[role="dialog"]');
  if (!dialog) throw new Error("Missing reject dialog");
  const field = dialog.querySelector("textarea");
  const checkbox = dialog.querySelector('input[type="checkbox"]') as HTMLInputElement | null;
  if (!field || !checkbox) throw new Error("Missing reject controls");
  expect(checkbox.checked).toBe(true);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
      field,
      "Duplicate of approved submission",
    );
    field.dispatchEvent(new Event("input", { bubbles: true }));
    checkbox.click();
  });
  expect(checkbox.checked).toBe(false);
  await act(async () => button("Reject", dialog).click());
  expect(api.review).toHaveBeenCalledWith({
    id: submission.id,
    decision: "reject",
    reason: "Duplicate of approved submission",
    notify: false,
  });
});
