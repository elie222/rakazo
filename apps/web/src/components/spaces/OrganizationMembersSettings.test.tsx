// @vitest-environment ctrl-dom
import type { OrganizationMembers } from "@rakazo/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { QueryUserProvider } from "../../lib/query/query";
import type { Organization } from "../../lib/spaces/organizations";
import { OrganizationMembersSettings } from "./OrganizationMembersSettings";

const { rpc, toast } = vi.hoisted(() => ({
  rpc: {
    organizations: {
      members: {
        list: vi.fn(),
        addAllowedDomain: vi.fn(),
        removeAllowedDomain: vi.fn(),
        setBudget: vi.fn(),
        setRole: vi.fn(),
        remove: vi.fn(),
      },
      invitations: { createMany: vi.fn(), cancel: vi.fn() },
    },
  },
  toast: Object.assign(vi.fn(), { error: vi.fn() }),
}));

vi.mock("@rakazo/ui-web", () => {
  const Plain = ({ children }: { children?: ReactNode }) => <>{children}</>;
  const PlainButton = ({
    variant: _variant,
    size: _size,
    ...props
  }: ComponentProps<"button"> & { variant?: string; size?: string }) => (
    <button type="button" {...props} />
  );
  return {
    Badge: Plain,
    FieldError: Plain,
    Button: PlainButton,
    CopyTextFallback: () => null,
    SectionHeading: ({
      variant: _variant,
      ...props
    }: ComponentProps<"h3"> & { variant?: string }) => <h3 {...props} />,
    DropdownMenu: Plain,
    DropdownMenuContent: Plain,
    DropdownMenuItem: PlainButton,
    DropdownMenuSeparator: () => null,
    DropdownMenuTrigger: () => null,
    Input: ({
      size: _size,
      ...props
    }: Omit<ComponentProps<"input">, "size"> & { size?: string }) => <input {...props} />,
    toast,
    writeClipboard: async () => true,
  };
});
vi.mock("../../lib/query/space-rpc", () => ({
  useSpaceRpc: () => rpc,
  useBoundSpaceId: () => undefined,
}));
vi.mock("../../lib/query/rpc", () => ({
  rpc,
  rpcForSpace: () => rpc,
  createSpaceRpc: () => rpc,
  selectedSpaceId: () => "space-1",
}));

const organization = { id: "org-1", name: "Acme" } as Organization;
const owner = {
  userId: "user-owner",
  name: "Ada Lovelace",
  email: "ada@acme.test",
  image: null,
  role: "owner" as const,
  manageable: false,
  roleChangeable: false,
};

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.clearAllMocks();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

function listed(allowedDomains: string[], canManage = true): OrganizationMembers {
  return { members: [owner], invitations: [], canManage, allowedDomains };
}

async function render(members: OrganizationMembers) {
  rpc.organizations.members.list.mockResolvedValue(members);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <QueryUserProvider value="user-owner">
          <OrganizationMembersSettings organization={organization} onBack={vi.fn()} />
        </QueryUserProvider>
      </QueryClientProvider>,
    ),
  );
  await vi.waitFor(() => expect(host.querySelector('ul[aria-label="Members"]')).not.toBeNull());
}

const field = () => host.querySelector<HTMLInputElement>('input[aria-label="Allowed domain"]');
const button = (label: string) =>
  [...host.querySelectorAll("button")].find(
    (item) => item.textContent === label || item.getAttribute("aria-label") === label,
  );

async function type(text: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field(), text);
    field()!.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("lets a manager add and remove allowed domains", async () => {
  await render(listed([]));
  expect(host.textContent).toContain("Allowed domains");
  expect(host.textContent).not.toContain("Only email addresses on these domains can join.");

  rpc.organizations.members.addAllowedDomain.mockResolvedValue({ allowedDomains: ["acme.test"] });
  rpc.organizations.members.list.mockResolvedValue(listed(["acme.test"]));
  await type("Acme.test");
  await act(async () => field()?.form?.requestSubmit());
  expect(rpc.organizations.members.addAllowedDomain).toHaveBeenCalledWith({
    organizationId: "org-1",
    domain: "Acme.test",
  });
  await vi.waitFor(() => expect(button("Remove acme.test")).toBeTruthy());
  expect(field()?.value).toBe("");
  expect(host.textContent).toContain("Only email addresses on these domains can join.");

  rpc.organizations.members.removeAllowedDomain.mockResolvedValue({ allowedDomains: [] });
  await act(async () => button("Remove acme.test")?.click());
  expect(rpc.organizations.members.removeAllowedDomain).toHaveBeenCalledWith({
    organizationId: "org-1",
    domain: "acme.test",
  });
});

it("shows a refused domain as a toast and keeps what was typed", async () => {
  await render(listed([]));
  rpc.organizations.members.addAllowedDomain.mockRejectedValue(
    new Error("Enter a domain such as example.com"),
  );
  await type("*.acme.test");
  await act(async () => field()?.form?.requestSubmit());
  await vi.waitFor(() =>
    expect(toast.error).toHaveBeenCalledWith("Enter a domain such as example.com"),
  );
  expect(field()?.value).toBe("*.acme.test");
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

it("shows members the allowed domains without controls, and nothing when there are none", async () => {
  await render(listed(["acme.test"], false));
  expect(host.textContent).toContain("acme.test");
  expect(field()).toBeNull();
  expect(button("Remove acme.test")).toBeUndefined();

  await act(async () => root.unmount());
  root = createRoot(host);
  await render(listed([], false));
  expect(host.textContent).not.toContain("Allowed domains");
});

it("keeps estimated costs separate and saves an exact credit limit", async () => {
  await render({
    ...listed([]),
    members: [
      {
        ...owner,
        monthlyUsage: {
          editable: true,
          calls: 2,
          tokens: 10,
          missingTokens: 0,
          measuredUsd: 1,
          estimatedUsd: 2,
          unpriced: 0,
          settledUsd: 1,
          reservedUsd: 0,
          budgetCents: 150,
        },
      },
    ],
  });
  expect(host.textContent).toContain("Measured: $1.00");
  expect(host.textContent).toContain("estimated: $2.00");
  await act(async () => button("Edit budget")?.click());
  const input = host.querySelector<HTMLInputElement>(
    'input[aria-label="Monthly credit budget (USD)"]',
  )!;
  for (const value of ["0.001", "0,01"]) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(button("Save budget")?.disabled).toBe(value === "0.001");
  }
  await act(async () => input.form?.requestSubmit());
  expect(rpc.organizations.members.setBudget).toHaveBeenCalledWith({
    organizationId: "org-1",
    userId: owner.userId,
    budgetCents: 1,
  });
});
