// @vitest-environment jsdom

import type { ApprovalRuleScope } from "@rakazo/contracts";
import type { Deferred } from "@rakazo/core/test-async";
import { deferred } from "@rakazo/core/test-async";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ComponentProps, ReactElement, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";

const rpcMock = vi.hoisted(() => ({
  approvalRules: { list: vi.fn(), set: vi.fn(), remove: vi.fn() },
  autoReview: { get: vi.fn(), set: vi.fn() },
  spendingLimit: { get: vi.fn(), set: vi.fn(), payments: vi.fn() },
}));
const toastError = vi.hoisted(() => vi.fn());
/** The space each mode change named. */
const wrote = vi.hoisted(() => [] as (string | null)[]);
vi.mock("../../lib/query/rpc", () => {
  const clientFor = (spaceId: string | null) => ({
    ...rpcMock,
    autoReview: {
      ...rpcMock.autoReview,
      set: (input: unknown) => {
        wrote.push(spaceId);
        return rpcMock.autoReview.set(input);
      },
    },
  });
  return {
    rpc: clientFor(null),
    rpcForSpace: clientFor,
    createSpaceRpc: clientFor,
    selectedSpaceId: () => null,
  };
});
// Menus and popovers render open and inline, so a test clicks straight through them.
vi.mock("@rakazo/ui-web", async (importOriginal) => {
  const { Button } = await importOriginal<typeof import("@rakazo/ui-web")>();
  const { createContext, useContext } = await import("react");
  const Group = createContext<{ value: string[]; onValueChange: (value: string[]) => void }>({
    value: [],
    onValueChange: () => undefined,
  });
  const Plain = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  const Trigger = ({
    render,
    children,
    ...props
  }: ComponentProps<"button"> & { render?: ReactElement<{ disabled?: boolean }> }) => (
    <button type="button" disabled={render?.props.disabled} {...props}>
      {children}
    </button>
  );
  return {
    Button,
    ToggleGroup: ({
      value,
      onValueChange,
      children,
      spacing: _spacing,
      ...props
    }: Omit<ComponentProps<"div">, "onChange"> & {
      value: string[];
      onValueChange: (value: string[]) => void;
      spacing?: number;
      disabled?: boolean;
    }) => (
      <Group.Provider value={{ value, onValueChange }}>
        <div {...props}>{children}</div>
      </Group.Provider>
    ),
    ToggleGroupItem: ({ value, children }: { value: string; children?: ReactNode }) => {
      const group = useContext(Group);
      return (
        <button
          type="button"
          aria-pressed={group.value.includes(value)}
          onClick={() => group.onValueChange([value])}
        >
          {children}
        </button>
      );
    },
    SectionHeading: ({ children }: { children?: ReactNode }) => <h3>{children}</h3>,
    Skeleton: () => <div data-skeleton />,
    cn: (...classes: unknown[]) => classes.filter(Boolean).join(" "),
    toast: { error: toastError },
    Popover: Plain,
    PopoverTrigger: Trigger,
    PopoverContent: Plain,
    Command: Plain,
    CommandList: Plain,
    CommandGroup: ({ heading, children }: { heading?: string; children?: ReactNode }) => (
      <div data-heading={heading}>{children}</div>
    ),
    CommandItem: ({ onSelect, children }: { onSelect: () => void; children?: ReactNode }) => (
      <button type="button" data-picker-item onClick={onSelect}>
        {children}
      </button>
    ),
    ListSearchInput: ({
      query,
      setQuery,
      label,
    }: {
      query: string;
      setQuery: (query: string) => void;
      label: string;
    }) => <input aria-label={label} value={query} onChange={(e) => setQuery(e.target.value)} />,
  };
});

import { SpaceRpcProvider } from "../../lib/query/space-rpc";
import { ApprovalRulesSettings } from "./ApprovalRulesSettings";

const settings = { mode: "ask", enabled: false, skipApprovals: false, checkerAvailable: true };

beforeEach(() => {
  vi.resetAllMocks();
  wrote.length = 0;
  // Nothing to pay with yet, so the spending limit stays out of the way.
  rpcMock.spendingLimit.get.mockResolvedValue({ limit: null, spent: 0, shown: false });
});

async function render(scope: ApprovalRuleScope = "account") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <ApprovalRulesSettings scope={scope} />
      </QueryClientProvider>,
    );
  });
  return { container, root, client };
}

const button = (container: HTMLElement, name: string, within = "") =>
  [...container.querySelectorAll<HTMLButtonElement>(`${within} button`)].find(
    (candidate) => candidate.textContent === name || candidate.getAttribute("aria-label") === name,
  );

const group = (effect: string) => `[data-testid="approval-rules-${effect}"]`;
const row = (rule: string) => `[aria-label="${rule}"]`;
const pickerItems = (container: HTMLElement) =>
  [...container.querySelectorAll("[data-picker-item]")].map((item) => item.textContent);

it("sets the mode, says what it does, and lists Auto only when an approval model is there", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  rpcMock.approvalRules.list.mockResolvedValue([]);
  rpcMock.autoReview.get.mockResolvedValue({ ...settings, checkerAvailable: false });
  rpcMock.autoReview.set.mockResolvedValueOnce({
    ...settings,
    checkerAvailable: false,
    mode: "never",
    awayMode: "ask",
    skipApprovals: true,
  });
  rpcMock.autoReview.set.mockResolvedValueOnce({
    ...settings,
    checkerAvailable: false,
    mode: "never",
    awayMode: "never",
    skipApprovals: true,
  });
  const { container, root } = await render();
  try {
    await vi.waitFor(() =>
      expect(button(container, "Ask")?.getAttribute("aria-pressed")).toBe("true"),
    );
    expect(container.textContent).toContain(
      "Asks before sending, spending or changing anything in your apps.",
    );
    expect(button(container, "Auto")).toBeUndefined();
    // Ask mode hides the second row (progressive disclosure).
    expect(container.querySelector('[data-testid="approval-away-mode"]')).toBeNull();
    await act(async () => button(container, "Never ask", '[data-testid="approval-mode"]')?.click());
    expect(rpcMock.autoReview.set).toHaveBeenLastCalledWith({
      scope: "account",
      mode: "never",
      awayMode: "ask",
    });
    await vi.waitFor(() =>
      expect(
        button(container, "Never ask", '[data-testid="approval-mode"]')?.getAttribute(
          "aria-pressed",
        ),
      ).toBe("true"),
    );
    expect(container.querySelector('[data-testid="approval-away-mode"]')).not.toBeNull();
    expect(
      button(container, "Ask", '[data-testid="approval-away-mode"]')?.getAttribute("aria-pressed"),
    ).toBe("true");
    expect(container.textContent).toContain(
      "In your chats, asks only before purchases and the first use of your computer.",
    );
    // Flipping When you're away to Never ask saves only awayMode.
    await act(async () =>
      button(container, "Never ask", '[data-testid="approval-away-mode"]')?.click(),
    );
    expect(rpcMock.autoReview.set).toHaveBeenLastCalledWith({
      scope: "account",
      awayMode: "never",
    });
    await vi.waitFor(() =>
      expect(container.textContent).toContain(
        "Asks only before purchases and the first use of your computer. Only Block rules apply.",
      ),
    );
    // No rules yet, so no rule groups.
    expect(container.querySelector('[data-testid^="approval-rules-"]')).toBeNull();
    await act(async () => root.unmount());
  } finally {
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("says why one bot's Ask rule waits in Never ask", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  rpcMock.approvalRules.list.mockResolvedValue([]);
  rpcMock.autoReview.get.mockResolvedValue({ ...settings, mode: "never", skipApprovals: true });
  const { container, root } = await render({ botId: "bot-1" });
  try {
    await vi.waitFor(() =>
      expect(container.textContent).toContain("Only Block rules apply in Never ask."),
    );
    await act(async () => root.unmount());
  } finally {
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("keeps one bot's Allow and Ask rules in use in Never ask while away runs still ask", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  rpcMock.approvalRules.list.mockResolvedValue([
    { id: "a", effect: "always_allow", matchKind: "command", matchValue: "git push" },
    { id: "b", effect: "require_approval", matchKind: "tool", matchValue: "write_file" },
  ]);
  const never = { ...settings, mode: "never", skipApprovals: true };
  rpcMock.autoReview.get.mockResolvedValue({ ...never, awayMode: "ask" });
  const { container, root, client } = await render({ botId: "bot-1" });
  const unused = () => container.querySelectorAll("[data-unused]").length;
  try {
    await vi.waitFor(() => expect(button(container, "Ask", row("Write file"))).toBeDefined());
    await vi.waitFor(() => expect(client.isFetching()).toBe(0));
    expect(unused()).toBe(0);
    expect(container.textContent).not.toContain("Only Block rules apply");

    rpcMock.autoReview.get.mockResolvedValue({ ...never, awayMode: "never" });
    await act(async () => client.invalidateQueries());
    await vi.waitFor(() => expect(unused()).toBe(2));
    expect(container.textContent).toContain("Only Block rules apply in Never ask.");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("adds every site to one bot's own rules, without a mode", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const scope = { botId: "bot-1" };
  const everySite = { effect: "always_allow", matchKind: "site", matchValue: "*" };
  rpcMock.approvalRules.list.mockResolvedValue([]);
  rpcMock.approvalRules.set.mockResolvedValue({ id: "rule-1", createdAt: "", ...everySite });
  rpcMock.autoReview.get.mockResolvedValue(settings);
  const { container, root } = await render(scope);
  try {
    await vi.waitFor(() => expect(button(container, "Add rule")?.disabled).toBe(false));
    expect(container.querySelector('[data-testid="approval-mode"]')).toBeNull();
    expect(pickerItems(container)).toContain("User computer shell");
    await act(async () => button(container, "Every site")?.click());
    expect(rpcMock.approvalRules.set).toHaveBeenCalledExactlyOnceWith({ scope, ...everySite });
    await vi.waitFor(() =>
      expect(button(container, "Allow", row("Every site"))?.getAttribute("aria-pressed")).toBe(
        "true",
      ),
    );
    expect(pickerItems(container)).not.toContain("Every site");
    await act(async () => root.unmount());
  } finally {
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("offers one bot every site, then shell commands and tools, and starts a command as Ask", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const scope = { botId: "bot-1" };
  const push = { effect: "require_approval", matchKind: "command", matchValue: "git push" };
  rpcMock.approvalRules.list.mockResolvedValue([]);
  rpcMock.approvalRules.set.mockResolvedValue({ id: "rule-1", createdAt: "", ...push });
  rpcMock.autoReview.get.mockResolvedValue(settings);
  const { container, root } = await render(scope);
  try {
    await vi.waitFor(() => expect(button(container, "Add rule")?.disabled).toBe(false));
    expect(pickerItems(container)[0]).toBe("Every site");
    expect(
      [...container.querySelectorAll("[data-heading]")].map((node) =>
        node.getAttribute("data-heading"),
      ),
    ).toEqual(["Shell commands", "Tools"]);
    await act(async () => button(container, "git push")?.click());
    expect(rpcMock.approvalRules.set).toHaveBeenCalledExactlyOnceWith({ scope, ...push });
    await vi.waitFor(() =>
      expect(button(container, "Ask", row("Shell · git push"))?.getAttribute("aria-pressed")).toBe(
        "true",
      ),
    );
    expect(pickerItems(container)).not.toContain("git push");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("keeps one bot's rules in one order, so a switched rule stays in its row", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const shell = { id: "s", effect: "deny", matchKind: "tool", matchValue: "shell" };
  rpcMock.approvalRules.list.mockResolvedValue([
    { id: "w", effect: "always_allow", matchKind: "tool", matchValue: "write_file" },
    shell,
    { id: "e", effect: "require_approval", matchKind: "site", matchValue: "*" },
  ]);
  rpcMock.approvalRules.set.mockResolvedValue({ ...shell, id: "s2", effect: "always_allow" });
  rpcMock.autoReview.get.mockResolvedValue({ ...settings, mode: "never", skipApprovals: true });
  const { container, root } = await render({ botId: "bot-1" });
  const order = () =>
    [...container.querySelectorAll('[aria-label^="Remove"]')].map((node) =>
      node.getAttribute("aria-label"),
    );
  const faded = () =>
    [...container.querySelectorAll("[data-unused]")].map((node) =>
      node.querySelector('[aria-label^="Remove"]')?.getAttribute("aria-label"),
    );
  try {
    await vi.waitFor(() =>
      expect(order()).toEqual(["Remove Every site", "Remove Shell", "Remove Write file"]),
    );
    expect(faded()).toEqual(["Remove Every site", "Remove Write file"]);
    const pressed = button(container, "Allow", row("Shell"))!;
    await act(async () => pressed.click());
    await vi.waitFor(() => expect(pressed.getAttribute("aria-pressed")).toBe("true"));
    expect(button(container, "Allow", row("Shell"))).toBe(pressed);
    expect(order()).toEqual(["Remove Every site", "Remove Shell", "Remove Write file"]);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("says what did not load and reads it again", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  rpcMock.approvalRules.list.mockResolvedValue([
    { id: "s", effect: "deny", matchKind: "tool", matchValue: "shell" },
  ]);
  rpcMock.approvalRules.list.mockRejectedValueOnce({});
  rpcMock.autoReview.get.mockResolvedValue(settings);
  rpcMock.autoReview.get.mockRejectedValueOnce({}).mockRejectedValueOnce({});
  const { container, root } = await render({ botId: "bot-1" });
  try {
    await vi.waitFor(() =>
      expect(container.textContent).toContain("Could not load approval rules"),
    );
    expect(button(container, "Add rule")?.disabled).toBe(true);
    await act(async () => button(container, "Retry")?.click());
    await vi.waitFor(() => expect(button(container, "Remove Shell")).toBeDefined());
    // Only the mode is missing now, and the rules stay usable.
    await vi.waitFor(() =>
      expect(container.textContent).toContain("Could not load the approval mode"),
    );
    expect(container.textContent).not.toContain("Could not load approval rules");
    expect(button(container, "Add rule")?.disabled).toBe(false);
    await act(async () => button(container, "Retry")?.click());
    await vi.waitFor(() => expect(button(container, "Retry")).toBeUndefined());
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("moves an allowed tool to Blocked, then removes it", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const allowed = {
    id: "rule-1",
    effect: "always_allow",
    matchKind: "tool",
    matchValue: "GMAIL_SEND_EMAIL",
    createdAt: "2026-10-25T00:00:00.000Z",
  };
  rpcMock.approvalRules.list.mockResolvedValue([allowed]);
  rpcMock.approvalRules.set.mockResolvedValue({ ...allowed, id: "rule-2", effect: "deny" });
  rpcMock.approvalRules.remove.mockResolvedValue({ ok: true });
  rpcMock.autoReview.get.mockResolvedValue(settings);
  const { container, root } = await render();
  try {
    await vi.waitFor(() =>
      expect(container.querySelector(group("always_allow"))?.textContent).toContain(
        "Gmail send email",
      ),
    );
    expect(button(container, "Allow", group("always_allow"))?.getAttribute("aria-pressed")).toBe(
      "true",
    );
    await act(async () => button(container, "Block", group("always_allow"))?.click());
    expect(rpcMock.approvalRules.set).toHaveBeenLastCalledWith({
      scope: "account",
      effect: "deny",
      matchKind: "tool",
      matchValue: "GMAIL_SEND_EMAIL",
    });
    await vi.waitFor(() => expect(container.querySelector(group("always_allow"))).toBeNull());
    expect(container.querySelector(group("deny"))?.textContent).toContain("Gmail send email");
    await act(async () => button(container, "Remove Gmail send email", group("deny"))?.click());
    expect(rpcMock.approvalRules.remove).toHaveBeenLastCalledWith({
      scope: "account",
      id: "rule-2",
    });
    await vi.waitFor(() => expect(container.querySelector(group("deny"))).toBeNull());
    await act(async () => root.unmount());
  } finally {
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("grays out allow and ask rules in Never ask, where only blocks apply", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  rpcMock.approvalRules.list.mockResolvedValue([
    { id: "a", effect: "always_allow", matchKind: "tool", matchValue: "send_email" },
    { id: "b", effect: "require_approval", matchKind: "tool", matchValue: "write_file" },
    { id: "c", effect: "deny", matchKind: "tool", matchValue: "shell" },
  ]);
  rpcMock.autoReview.get.mockResolvedValue({ ...settings, mode: "never", skipApprovals: true });
  const { container, root } = await render();
  try {
    await vi.waitFor(() => expect(container.querySelector(group("deny"))).not.toBeNull());
    const unused = (effect: string) =>
      container.querySelector(group(effect))!.parentElement!.hasAttribute("data-unused");
    expect([unused("always_allow"), unused("require_approval"), unused("deny")]).toEqual([
      true,
      true,
      false,
    ]);
    expect(container.textContent).toContain("Only Block rules apply.");
    await act(async () => root.unmount());
  } finally {
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("offers Ask and Block, not Allow, for a tool a person approves every time", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  rpcMock.approvalRules.list.mockResolvedValue([
    {
      id: "s",
      effect: "require_approval",
      matchKind: "tool",
      matchValue: "suggest_approval_rule",
    },
  ]);
  rpcMock.autoReview.get.mockResolvedValue(settings);
  const { container, root } = await render();
  try {
    await vi.waitFor(() =>
      expect(button(container, "Ask", group("require_approval"))).toBeDefined(),
    );
    expect(button(container, "Block", group("require_approval"))).toBeDefined();
    expect(button(container, "Allow", group("require_approval"))).toBeUndefined();
    await act(async () => root.unmount());
  } finally {
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("groups older category rules by what they do and only offers to remove them", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  rpcMock.approvalRules.list.mockResolvedValue([
    { id: "rule-1", effect: "require_approval", matchKind: "tool", matchValue: "send_email" },
    { id: "rule-2", effect: "require_approval", matchKind: "category", matchValue: "email" },
    { id: "rule-3", effect: "always_allow", matchKind: "category", matchValue: "purchase" },
  ]);
  rpcMock.autoReview.get.mockResolvedValue(settings);
  const { container, root } = await render();
  try {
    await vi.waitFor(() =>
      expect(container.querySelector(group("require_approval"))?.textContent).toContain(
        "Send email",
      ),
    );
    expect(container.querySelector(group("require_approval"))?.textContent).toContain("Email");
    expect(container.querySelector(group("always_allow"))?.textContent).toContain("Purchase");
    const allowed = container.querySelector(group("always_allow"))!;
    expect(allowed.querySelector("[aria-pressed]")).toBeNull();
    expect(button(container, "Remove Purchase", group("always_allow"))).toBeDefined();
    await act(async () => root.unmount());
  } finally {
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("keeps a saved mode when the revisit's older background read lands after it", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  rpcMock.approvalRules.list.mockResolvedValue([]);
  rpcMock.autoReview.get.mockResolvedValueOnce(settings);
  rpcMock.autoReview.set.mockResolvedValue({ ...settings, mode: "never", skipApprovals: true });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement("div");
  document.body.append(container);
  const mount = async () => {
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ApprovalRulesSettings scope="account" />
        </QueryClientProvider>,
      );
    });
    return root;
  };
  const neverAsk = () => button(container, "Never ask");
  try {
    const first = await mount();
    await vi.waitFor(() =>
      expect(button(container, "Ask")?.getAttribute("aria-pressed")).toBe("true"),
    );
    await act(async () => first.unmount());

    const resolveRead = deferred<typeof settings>();
    rpcMock.autoReview.get.mockImplementationOnce(() => resolveRead.promise);
    const second = await mount();
    // Cached, so the mode can change while the refresh is out.
    expect(rpcMock.autoReview.get).toHaveBeenCalledTimes(2);
    await act(async () => neverAsk()?.click());
    await vi.waitFor(() => expect(neverAsk()?.getAttribute("aria-pressed")).toBe("true"));
    await act(async () => resolveRead.resolve(settings));
    // Query updates reach components on a timer; let any late write land.
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(neverAsk()?.getAttribute("aria-pressed")).toBe("true");
    await act(async () => second.unmount());
  } finally {
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("reads and writes a Space's own approvals apart from the account's", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const rule = {
    id: "rule-1",
    effect: "always_allow",
    matchKind: "tool",
    matchValue: "send_email",
  };
  rpcMock.approvalRules.list.mockImplementation(async ({ scope }: { scope: string }) =>
    scope === "space" ? [rule] : [],
  );
  rpcMock.approvalRules.remove.mockResolvedValue({ ok: true });
  rpcMock.autoReview.get.mockResolvedValue(settings);
  rpcMock.autoReview.set.mockResolvedValue({ ...settings, mode: "auto", enabled: true });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const show = (scope: "account" | "space") =>
    act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ApprovalRulesSettings scope={scope} />
        </QueryClientProvider>,
      );
    });
  try {
    await show("space");
    await vi.waitFor(() => expect(button(container, "Remove Send email")).toBeDefined());
    expect(rpcMock.autoReview.get).toHaveBeenCalledWith({ scope: "space" }, expect.anything());
    await act(async () => button(container, "Auto")?.click());
    expect(rpcMock.autoReview.set).toHaveBeenLastCalledWith({
      scope: "space",
      mode: "auto",
      awayMode: "auto",
    });
    await act(async () => button(container, "Remove Send email")?.click());
    expect(rpcMock.approvalRules.remove).toHaveBeenLastCalledWith({
      scope: "space",
      id: "rule-1",
    });

    await show("account");
    await vi.waitFor(() =>
      expect(rpcMock.approvalRules.list).toHaveBeenCalledWith(
        { scope: "account" },
        expect.anything(),
      ),
    );
    await vi.waitFor(() => expect(button(container, "Remove Send email")).toBeUndefined());
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("adds a tool from the searchable picker, which leaves out tools that have a rule", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  rpcMock.approvalRules.list.mockResolvedValue([
    { id: "blocked", effect: "deny", matchKind: "tool", matchValue: "write_file" },
  ]);
  rpcMock.autoReview.get.mockResolvedValue(settings);
  rpcMock.approvalRules.set.mockResolvedValue({
    id: "new",
    effect: "require_approval",
    matchKind: "tool",
    matchValue: "shell",
  });
  const { container, root } = await render("space");
  try {
    await vi.waitFor(() => expect(button(container, "Add rule")!.disabled).toBe(false));
    expect(pickerItems(container)).not.toContain("Write file");
    const search = container.querySelector<HTMLInputElement>(
      'input[aria-label="Search tools or commands"]',
    )!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        search,
        "shel",
      );
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(pickerItems(container)).toEqual(["Shell", "User computer shell"]);
    await act(async () => button(container, "Shell")!.click());
    expect(rpcMock.approvalRules.set).toHaveBeenCalledWith({
      scope: "space",
      effect: "require_approval",
      matchKind: "tool",
      matchValue: "shell",
    });
    await vi.waitFor(() =>
      expect(container.querySelector(group("require_approval"))?.textContent).toContain("Shell"),
    );
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("shows why adding a rule failed", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  rpcMock.approvalRules.list.mockResolvedValue([]);
  rpcMock.autoReview.get.mockResolvedValue(settings);
  rpcMock.approvalRules.set.mockRejectedValue(new Error("Could not save"));
  const { container, root } = await render();
  try {
    await vi.waitFor(() => expect(button(container, "Add rule")!.disabled).toBe(false));
    await act(async () => button(container, "Shell")!.click());
    await vi.waitFor(() => expect(toastError).toHaveBeenCalledWith("Could not save"));
    expect(container.querySelector('[data-testid^="approval-rules-"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("saves a change once for two clicks in one tick, in the Space the page is bound to", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  rpcMock.approvalRules.list.mockResolvedValue([]);
  rpcMock.autoReview.get.mockResolvedValue(settings);
  let saved: Deferred<typeof settings> | undefined;
  rpcMock.autoReview.set.mockImplementation(() => {
    saved = deferred();
    return saved.promise;
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <SpaceRpcProvider spaceId="space-b">
            <ApprovalRulesSettings scope="space" />
          </SpaceRpcProvider>
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => expect(button(container, "Add rule")!.disabled).toBe(false));
    await act(async () => {
      button(container, "Never ask")?.click();
      button(container, "Never ask")?.click();
    });
    expect(rpcMock.autoReview.set.mock.calls).toEqual([
      [{ scope: "space", mode: "never", awayMode: "ask" }],
    ]);
    expect(wrote).toEqual(["space-b"]);
    expect(button(container, "Add rule")!.disabled).toBe(true);
    await act(async () => saved?.resolve({ ...settings, mode: "never", skipApprovals: true }));
    await vi.waitFor(() => expect(button(container, "Add rule")!.disabled).toBe(false));
    expect(button(container, "Never ask")?.getAttribute("aria-pressed")).toBe("true");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("moves focus to a neighbour after removal unless the person has moved on", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  rpcMock.approvalRules.list.mockResolvedValue(
    ["create_bot", "shell", "write_file", "send_email"].map((id) => ({
      id,
      effect: "deny",
      matchKind: "tool",
      matchValue: id,
    })),
  );
  rpcMock.autoReview.get.mockResolvedValue(settings);
  const { container, root } = await render({ botId: "bot-1" });
  try {
    await vi.waitFor(() => expect(button(container, "Remove Shell")).toBeDefined());
    for (const [name, next] of [
      ["Shell", "Remove Write file"],
      ["Write file", "Remove Send email"],
      ["Send email", null],
    ] as const) {
      const removal = deferred();
      rpcMock.approvalRules.remove.mockReturnValueOnce(removal.promise);
      const remove = button(container, `Remove ${name}`)!;
      remove.focus();
      await act(async () => remove.click());
      expect(document.activeElement).toBe(remove);
      const target = next ? button(container, next)! : button(container, "Ask", row("Create bot"))!;
      if (!next) target.focus();
      await act(async () => removal.resolve());
      await vi.waitFor(() => expect(container.contains(remove)).toBe(false));
      expect(document.activeElement).toBe(target);
    }
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("names the change that failed", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  rpcMock.approvalRules.list.mockResolvedValue([
    { id: "rule-1", effect: "deny", matchKind: "tool", matchValue: "shell" },
  ]);
  rpcMock.autoReview.get.mockResolvedValue(settings);
  rpcMock.approvalRules.remove.mockRejectedValue({});
  rpcMock.approvalRules.set.mockRejectedValue({});
  const { container, root } = await render();
  try {
    await vi.waitFor(() => expect(button(container, "Remove Shell")).toBeDefined());
    await act(async () => button(container, "Remove Shell")?.click());
    await vi.waitFor(() => expect(toastError).toHaveBeenCalledWith("Could not remove rule"));
    expect(button(container, "Remove Shell")!.disabled).toBe(false);

    await act(async () => button(container, "Ask", group("deny"))?.click());
    await vi.waitFor(() => expect(toastError).toHaveBeenLastCalledWith("Could not save rule"));
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("keeps a change that lands after the page closed, for when it reopens", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  rpcMock.approvalRules.list.mockResolvedValue([]);
  rpcMock.autoReview.get.mockResolvedValueOnce(settings);
  let saved: Deferred<typeof settings> | undefined;
  rpcMock.autoReview.set.mockImplementation(() => {
    saved = deferred();
    return saved.promise;
  });
  const first = await render();
  first.container.remove();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await vi.waitFor(() =>
      expect(button(first.container, "Ask")?.getAttribute("aria-pressed")).toBe("true"),
    );
    await act(async () => button(first.container, "Never ask")?.click());
    await act(async () => first.root.unmount());
    await act(async () => saved?.resolve({ ...settings, mode: "never", skipApprovals: true }));

    rpcMock.autoReview.get.mockReturnValue(new Promise(() => undefined));
    await act(async () => {
      root.render(
        <QueryClientProvider client={first.client}>
          <ApprovalRulesSettings scope="account" />
        </QueryClientProvider>,
      );
    });
    expect(button(container, "Never ask")?.getAttribute("aria-pressed")).toBe("true");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
