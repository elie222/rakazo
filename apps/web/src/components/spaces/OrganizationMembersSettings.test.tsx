// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

const rpcMock = vi.hoisted(() => ({
  organizations: {
    members: {
      list: vi.fn(),
      remove: vi.fn(),
      setRole: vi.fn(),
    },
    invitations: {
      create: vi.fn(),
      cancel: vi.fn(),
    },
  },
}));

vi.mock("../../lib/query/rpc", () => ({
  rpc: rpcMock,
  rpcForSpace: () => rpcMock,
  createSpaceRpc: () => rpcMock,
  selectedSpaceId: () => null,
}));

vi.mock("@lingui/react/macro", () => {
  const t = (parts: TemplateStringsArray, ...values: unknown[]) =>
    String.raw({ raw: parts }, ...values);
  return { useLingui: () => ({ t }), Trans: ({ children }: { children: ReactNode }) => children };
});

vi.mock("@rakazo/ui-web", () => ({
  Badge: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  Button: ({
    variant: _variant,
    size: _size,
    ...props
  }: ComponentProps<"button"> & { variant?: string; size?: string }) => <button {...props} />,
  CopyTextFallback: () => null,
  DropdownMenu: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuItem: ({
    variant: _variant,
    children,
    ...props
  }: ComponentProps<"button"> & { variant?: string }) => (
    <button type="button" {...props}>
      {children}
    </button>
  ),
  DropdownMenuSeparator: () => null,
  DropdownMenuTrigger: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Input: (props: ComponentProps<"input">) => <input {...props} />,
  toast: vi.fn(),
}));

vi.mock("../ConfirmDialog", () => ({
  ConfirmDialog: ({
    error,
    onCancel,
    onConfirm,
  }: {
    error?: string | null;
    onCancel: () => void;
    onConfirm: () => void;
  }) => (
    <div data-testid="confirm-dialog">
      {error ? <p role="alert">{error}</p> : null}
      <button type="button" onClick={onConfirm}>
        Confirm
      </button>
      <button type="button" onClick={onCancel}>
        Cancel
      </button>
    </div>
  ),
}));

import { QueryUserProvider } from "../../lib/query/query";
import { OrganizationMembersSettings } from "./OrganizationMembersSettings";

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

it("clears a failed member removal error when cancelling the dialog", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  rpcMock.organizations.members.list.mockResolvedValue({
    canManage: true,
    members: [
      {
        userId: "user-owner",
        name: "Ada Lovelace",
        email: "ada@example.test",
        image: null,
        role: "owner",
        roleChangeable: false,
        manageable: false,
      },
      {
        userId: "user-bob",
        name: "Bob Stone",
        email: "bob@example.test",
        image: null,
        role: "member",
        roleChangeable: false,
        manageable: true,
      },
    ],
    invitations: [],
  });
  rpcMock.organizations.members.remove.mockRejectedValue(new Error("Cannot remove member"));

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);

  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <QueryUserProvider value="user-owner">
          <OrganizationMembersSettings
            organization={{
              id: "org-1",
              name: "Acme",
              defaultSpaceId: "space-1",
              spaceIds: ["space-1"],
              canManage: true,
              role: "owner",
              memberCount: 2,
            }}
            onBack={vi.fn()}
          />
        </QueryUserProvider>
      </QueryClientProvider>,
    );
  });

  const button = (label: string) =>
    [...container.querySelectorAll("button")].find((el) => el.textContent === label);

  await vi.waitFor(() => expect(button("Remove")).toBeDefined());
  await act(async () => button("Remove")?.click());
  await act(async () => button("Confirm")?.click());

  await vi.waitFor(() =>
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "Cannot remove member",
    ),
  );

  await act(async () => button("Cancel")?.click());
  expect(container.querySelector('[data-testid="confirm-dialog"]')).toBeNull();
  expect(container.querySelector('[role="alert"]')).toBeNull();

  await act(async () => root.unmount());
  container.remove();
});
