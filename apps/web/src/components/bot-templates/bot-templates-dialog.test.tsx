// @vitest-environment ctrl-dom
import type { Bot, BotTemplateListing } from "@rakazo/contracts";
import { BOT_TEMPLATE_CHANGED } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const bots = vi.hoisted(() => ({
  templateShares: vi.fn(),
  reviewTemplateShare: vi.fn(),
  templates: vi.fn(),
  createFromTemplate: vi.fn(),
  get: vi.fn(),
  list: vi.fn(),
}));
vi.mock("../../lib/query/rpc", () => {
  const rpc = {
    bots,
    connections: { catalog: vi.fn(async () => []) },
    notifications: { subscribe: () => deferred().promise },
  };
  return { rpc, rpcForSpace: () => rpc, createSpaceRpc: () => rpc, selectedSpaceId: () => null };
});
vi.mock("@rakazo/chat-ui/web", async () => {
  const { createContext } = await import("react");
  return {
    LinkFaviconsContext: createContext<unknown>(null),
    RemoteImagesContext: createContext(false),
    ChatMarkdown: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  };
});
vi.mock("@rakazo/ui-web", () => {
  const Box = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    Button: ({
      variant: _variant,
      size: _size,
      ...props
    }: ComponentProps<"button"> & { variant?: string; size?: string }) => (
      <button type="button" {...props} />
    ),
    Dialog: ({ open, children }: { open: boolean; children: ReactNode }) =>
      open ? <div>{children}</div> : null,
    DialogFooter: Box,
    Disclosure: () => null,
    Tabs: Box,
    TabsList: Box,
    TabsTrigger: Box,
    Textarea: "textarea",
    DialogClose: () => null,
    DialogContent: Box,
    DialogHeader: Box,
    DialogTitle: Box,
    SectionHeading: Box,
    Spinner: () => <span role="status" />,
    cn: (...classes: unknown[]) => classes.filter(Boolean).join(" "),
  };
});
vi.mock("../integrations/plugin-marketplace", () => ({ PluginLogo: () => null, ROW_HOVER: "" }));

import { useSpaceQueries } from "../../lib/query/query";
import { SharedBotsPanel } from "../../pages/bot-templates/SharedBotsPanel";
import { BotTemplatesDialog } from "./bot-templates-dialog";

const template: BotTemplateListing = {
  id: "weekly-digest",
  version: 3,
  name: "Weekly digest",
  summary: "A summary every Friday",
  sample: "**Friday**",
  description: "",
  instructions: "Summarize the week.",
  skills: [],
  routines: [],
  apps: [],
  botId: null,
};
const made = { id: "bot-new", name: "Weekly digest" } as Bot;

/** Another screen that lists the space's bots. */
function Roster() {
  useQuery(useSpaceQueries().bots.list.queryOptions());
  return null;
}

const onOpenBot = vi.fn();
let container: HTMLDivElement;
let root: Root;
async function render(listed: BotTemplateListing = template) {
  bots.templates.mockResolvedValue([listed]);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (open: boolean) => (
    <QueryClientProvider client={client}>
      <Roster />
      {open ? <BotTemplatesDialog onClose={() => undefined} onOpenBot={onOpenBot} /> : null}
    </QueryClientProvider>
  );
  await act(async () => root.render(tree(true)));
  await vi.waitFor(() =>
    expect(container.querySelector('[data-testid="bot-template-card"]')).toBeTruthy(),
  );
  await act(async () =>
    container.querySelector<HTMLButtonElement>('[data-testid="bot-template-card"]')!.click(),
  );
  return {
    close: () => act(async () => root.render(tree(false))),
    reopen: () => act(async () => root.render(tree(true))),
  };
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  for (const call of Object.values(bots)) call.mockReset();
  bots.list.mockResolvedValue([]);
  onOpenBot.mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

function button(name: string) {
  return [...container.querySelectorAll("button")].find(
    (node) => node.textContent?.trim() === name,
  );
}
const back = () => container.querySelector<HTMLButtonElement>('button[aria-label="Back"]');
const alert = () => container.querySelector('[role="alert"]')?.textContent;

it("creates one bot, holds the page meanwhile, reads the bots again, then opens it and stays held", async () => {
  const creating = deferred<{ bot: Bot; created: boolean }>();
  bots.createFromTemplate.mockReturnValue(creating.promise);
  await render();
  await act(async () => {
    button("Create bot")?.click();
    button("Create bot")?.click();
  });
  expect(bots.createFromTemplate.mock.calls).toEqual([
    [{ templateId: "weekly-digest", version: 3, name: "Weekly digest" }],
  ]);
  expect(button("Creating…")?.disabled).toBe(true);
  expect(back()?.disabled).toBe(true);
  expect(onOpenBot).not.toHaveBeenCalled();

  await act(async () => creating.resolve({ bot: made, created: true }));
  await vi.waitFor(() => expect(onOpenBot).toHaveBeenCalledWith(made));
  expect(bots.list).toHaveBeenCalledTimes(2);
  expect(button("Creating…")?.disabled).toBe(true);
});

it("says why the bot was not created and offers the page again", async () => {
  bots.createFromTemplate.mockRejectedValue({ code: "INTERNAL_SERVER_ERROR" });
  await render();
  await act(async () => button("Create bot")?.click());
  expect(alert()).toBe("Could not create the bot");
  expect(button("Create bot")?.disabled).toBe(false);
  expect(back()?.disabled).toBe(false);
  expect(onOpenBot).not.toHaveBeenCalled();
  expect(bots.list).toHaveBeenCalledTimes(1);
});

it("reads the templates again when the one shown has changed", async () => {
  bots.createFromTemplate.mockRejectedValue({ data: { reason: BOT_TEMPLATE_CHANGED } });
  await render();
  await act(async () => button("Create bot")?.click());
  expect(alert()).toBe("This template was just updated. Check it again.");
  expect(bots.templates).toHaveBeenCalledTimes(2);
});

it("opens the bot a template already made, and says when it cannot", async () => {
  bots.get.mockRejectedValueOnce({ code: "INTERNAL_SERVER_ERROR" }).mockResolvedValue(made);
  await render({ ...template, botId: "bot-new" });
  await act(async () => button("Open")?.click());
  expect(alert()).toBe("Could not open the bot");
  expect(button("Open")?.disabled).toBe(false);

  await act(async () => button("Open")?.click());
  expect(bots.get).toHaveBeenLastCalledWith({ botId: "bot-new" });
  expect(onOpenBot).toHaveBeenCalledWith(made);
});

it("does not open a bot that arrives after the templates were closed", async () => {
  const creating = deferred<{ bot: Bot; created: boolean }>();
  bots.createFromTemplate.mockReturnValue(creating.promise);
  const dialog = await render();
  await act(async () => button("Create bot")?.click());
  await dialog.close();
  await act(async () => creating.resolve({ bot: made, created: true }));
  expect(onOpenBot).not.toHaveBeenCalled();
  // The roster still on screen lists the new bot.
  await vi.waitFor(() => expect(bots.list).toHaveBeenCalledTimes(2));
});

it("shows the bot's description and each skill's description among what a template adds", async () => {
  await render({
    ...template,
    description: "Sends the digest.",
    skills: [{ name: "Digest", description: "Writes the digest.", body: "Skill steps." }],
  });
  const rows = [...container.querySelectorAll<HTMLButtonElement>("button[aria-expanded]")];
  await act(async () => rows[0]!.click());
  expect(container.textContent).toContain("Sends the digest.");
  await act(async () => rows[1]!.click());
  expect(container.textContent).toContain("Writes the digest.");
  expect(container.textContent).toContain("Skill steps.");
});

it("offers Open when creation finishes after the picker has reopened", async () => {
  const creating = deferred<{ bot: Bot; created: boolean }>();
  bots.createFromTemplate.mockReturnValue(creating.promise);
  const dialog = await render();
  await act(async () => button("Create bot")!.click());
  await dialog.close();
  await dialog.reopen();
  await vi.waitFor(() => expect(bots.templates).toHaveBeenCalledTimes(2));
  await act(async () =>
    container.querySelector<HTMLButtonElement>('[data-testid="bot-template-card"]')!.click(),
  );
  expect(button("Create bot")).toBeTruthy();

  bots.templates.mockResolvedValue([{ ...template, botId: made.id }]);
  await act(async () => creating.resolve({ bot: made, created: true }));
  await vi.waitFor(() => expect(bots.list).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(button("Open")).toBeTruthy());
  expect(onOpenBot).not.toHaveBeenCalled();
});

async function openRejection() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  bots.templateShares.mockResolvedValue([{ id: "request", template, status: "pending" }]);
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <SharedBotsPanel />
      </QueryClientProvider>,
    ),
  );
  await vi.waitFor(() => expect(button("Reject")).toBeTruthy());
  await act(async () => button("Reject")!.click());
  const reason = container.querySelector("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      reason,
      "Needs changes",
    );
    reason.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return { client, reason };
}

it("retires a rejection draft when a refresh replaces the request for the same bot", async () => {
  const { client } = await openRejection();
  expect(container.querySelector("form")).toBeTruthy();
  bots.templateShares.mockResolvedValue([{ id: "replacement", template, status: "pending" }]);
  await act(async () => client.invalidateQueries());
  await vi.waitFor(() => expect(container.querySelector("form")).toBeNull());
  await act(async () => button("Reject")!.click());
  expect(container.querySelector("textarea")!.value).toBe("");
});

it("keeps the submitted reason fixed until the review settles", async () => {
  const review = deferred();
  bots.reviewTemplateShare.mockReturnValue(review.promise);
  const { reason } = await openRejection();
  await act(async () =>
    container.querySelector<HTMLButtonElement>('button[type="submit"]')!.click(),
  );
  expect(bots.reviewTemplateShare).toHaveBeenCalledWith({
    id: "request",
    decision: "reject",
    reason: "Needs changes",
  });
  expect(reason.readOnly || reason.disabled).toBe(true);
  await act(async () => review.resolve());
  expect(container.querySelector("form")).toBeNull();
});

it("only marks the submitted decision as in progress", async () => {
  bots.reviewTemplateShare.mockReturnValue(deferred().promise);
  await openRejection();
  await act(async () =>
    container.querySelector<HTMLButtonElement>('button[type="submit"]')!.click(),
  );
  expect(button("Rejecting…")?.disabled).toBe(true);
  expect(button("Approve")?.disabled).toBe(true);
});
