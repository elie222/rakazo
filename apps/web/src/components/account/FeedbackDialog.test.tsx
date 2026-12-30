// @vitest-environment ctrl-dom

import { FEEDBACK_ISSUE_URL, SUPPORT_EMAIL } from "@rakazo/contracts";
import { flush } from "@rakazo/core/test-async";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { feedback, toastSuccess, toastError, toggleValue } = vi.hoisted(() => ({
  feedback: { submit: vi.fn() },
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  toggleValue: { onChange: undefined as ((values: string[]) => void) | undefined },
}));

vi.mock("@rakazo/ui-web", () => {
  const Box = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    Button: (props: ComponentProps<"button">) => <button {...props} />,
    buttonVariants: () => "",
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
      open ? <div>{children}</div> : null,
    DialogContent: Box,
    DialogFooter: Box,
    DialogHeader: Box,
    DialogTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
    Textarea: ({ autoFocus: _autoFocus, ...props }: ComponentProps<"textarea">) => (
      <textarea {...props} />
    ),
    ToggleGroup: ({
      children,
      onValueChange,
    }: {
      children?: ReactNode;
      onValueChange?: (values: string[]) => void;
    }) => {
      toggleValue.onChange = onValueChange;
      return <div data-testid="kind-group">{children}</div>;
    },
    ToggleGroupItem: ({ value, children }: { value: string; children?: ReactNode }) => (
      <button type="button" data-value={value} onClick={() => toggleValue.onChange?.([value])}>
        {children}
      </button>
    ),
    toast: { success: toastSuccess, error: toastError },
    useCopyText: () => [false, vi.fn()] as const,
  };
});

vi.mock("../../lib/query/rpc", () => ({
  rpc: { feedback },
  rpcForSpace: () => ({ feedback }),
  createSpaceRpc: () => ({ feedback }),
  selectedSpaceId: () => "space-a",
}));

import { QueryUserProvider } from "../../lib/query/query";
import { FeedbackDialog } from "./FeedbackDialog";

let container: HTMLDivElement;
let root: Root;

async function render(billingEnabled: boolean, onOpenChange = vi.fn()) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <QueryUserProvider value="user-a">
          <FeedbackDialog billingEnabled={billingEnabled} open onOpenChange={onOpenChange} />
        </QueryUserProvider>
      </QueryClientProvider>,
    ),
  );
  return { onOpenChange };
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  feedback.submit.mockReset();
  toastSuccess.mockReset();
  toastError.mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("submits feedback to the API when billing is enabled (cloud)", async () => {
  feedback.submit.mockResolvedValue({ id: "report-1" });
  const { onOpenChange } = await render(true);

  const bugButton = container.querySelector<HTMLButtonElement>('button[data-value="bug"]')!;
  await act(async () => bugButton.click());

  const textarea = container.querySelector("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
      textarea,
      "  Sidebar flickers  ",
    );
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });

  const submit = container.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  await act(async () => submit.click());
  await act(flush);

  expect(feedback.submit).toHaveBeenCalledWith({ kind: "bug", description: "Sidebar flickers" });
  expect(toastSuccess).toHaveBeenCalledWith("Thanks for your feedback");
  expect(onOpenChange).toHaveBeenCalledWith(false);

  // Reopening the mounted dialog stays interactive for a second report.
  const textarea2 = container.querySelector("textarea")!;
  expect(textarea2.disabled).toBe(false);
  expect(textarea2.value).toBe("");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
      textarea2,
      "Second report",
    );
    textarea2.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => submit.click());
  await act(flush);
  expect(feedback.submit).toHaveBeenCalledTimes(2);
  expect(feedback.submit).toHaveBeenLastCalledWith({
    kind: "feedback",
    description: "Second report",
  });
});

it("clears the draft when Cancel is clicked", async () => {
  const { onOpenChange } = await render(true);
  const textarea = container.querySelector("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
      textarea,
      "Draft text",
    );
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const cancel = [...container.querySelectorAll("button")].find((b) => b.textContent === "Cancel")!;
  await act(async () => cancel.click());
  expect(onOpenChange).toHaveBeenCalledWith(false);
  expect(textarea.value).toBe("");
});

it("offers GitHub issue and email links for self-hosted deployments", async () => {
  await render(false);
  expect(container.querySelector("textarea")).toBeNull();

  const links = [...container.querySelectorAll("a")];
  expect(links.map((a) => a.getAttribute("href"))).toEqual([
    FEEDBACK_ISSUE_URL,
    `mailto:${SUPPORT_EMAIL}`,
  ]);
});
