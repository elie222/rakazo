// @vitest-environment ctrl-dom
import { i18n } from "@lingui/core";
import type { ModelCatalogEntry } from "@rakazo/contracts";
import { deferred, flush } from "@rakazo/core/test-async";
import { notifyManager, QueryClient } from "@tanstack/react-query";
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { QueryUserProvider } from "../../lib/query/query";
import { createQueryRoot } from "../../lib/query/query-root.test-support";
import { spaceChanged } from "../../lib/query/space-changes";
import { ModelsInUse } from "./models-in-use";

function spaceFixture() {
  return {
    me: vi.fn(),
    "spaces/list": vi.fn(),
    "spacePolicy/get": vi.fn(),
    "bots/list": vi.fn(),
    "bots/update": vi.fn(),
    "routines/listForMentions": vi.fn(),
    "routines/update": vi.fn(),
    "models/credentials": vi.fn(),
    "models/role": vi.fn(),
    "models/list": vi.fn(),
  };
}
const clients = { a: spaceFixture(), b: spaceFixture() };

const catalog: ModelCatalogEntry[] = [
  {
    provider: "openrouter",
    id: "chat",
    label: "Chat",
    providerName: "OpenRouter",
    billing: "",
    thinkingLevels: ["low", "high"],
  },
  { provider: "openrouter", id: "mini", label: "Mini", providerName: "OpenRouter", billing: "" },
];
const credentials = [
  { id: "key", provider: "openrouter", label: "OpenRouter", isDefault: true, hasKey: true },
];
const bot = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id,
  name,
  archivedAt: null,
  conversationMode: "shared",
  modelProvider: null,
  modelId: null,
  modelCredentialId: null,
  thinkingLevel: null,
  ...extra,
});
const routine = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id,
  name,
  modelProvider: null,
  modelId: null,
  thinkingLevel: null,
  ...extra,
});

let host: HTMLDivElement;
let root: ReturnType<typeof createQueryRoot>;
let queryClient: QueryClient;
beforeEach(() => {
  vi.stubGlobal("fetch", async (request: Request, init: RequestInit) => {
    const id = new Headers(init.headers).get("x-rakazo-space-id");
    if (id !== "a" && id !== "b") throw new Error("Missing Space");
    const path = new URL(request.url).pathname.slice("/rpc/".length);
    const routes: Record<string, (input?: unknown) => unknown> = clients[id];
    const handler = routes[path];
    if (!handler) throw new Error(path);
    const input = (await request.json()).json;
    const result = await (input === undefined ? handler() : handler(input));
    return Response.json({ json: result });
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  Element.prototype.scrollIntoView = () => undefined;
  i18n.loadAndActivate({ locale: "en", messages: {} });
  notifyManager.setScheduler((callback) => callback());
  for (const client of Object.values(clients)) {
    client.me.mockResolvedValue({ defaultProvider: "openrouter", defaultModel: "mini" });
    client["spacePolicy/get"].mockResolvedValue(null);
    client["models/credentials"].mockResolvedValue(credentials);
    client["models/role"].mockResolvedValue({ primary: null });
    client["models/list"].mockResolvedValue(catalog);
    client["bots/list"].mockResolvedValue([]);
    client["bots/update"].mockResolvedValue({});
    client["routines/listForMentions"].mockResolvedValue([]);
    client["routines/update"].mockResolvedValue({});
  }
  clients.a["spaces/list"].mockResolvedValue({
    spaces: [
      { id: "a", name: "Home" },
      { id: "b", name: "Work" },
    ],
  });
  host = document.createElement("div");
  document.body.append(host);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  root = createQueryRoot(host, queryClient);
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

async function render(scope: "account" | "space" = "account") {
  await act(async () =>
    root.render(
      <QueryUserProvider value="u">
        <ModelsInUse userId="u" spaceId="a" scope={scope} providerLabel={(id) => id} />
      </QueryUserProvider>,
    ),
  );
}
/** The list reads in steps (Spaces, then bots, then their routines), so let each one land. */
async function settle() {
  for (let step = 0; step < 4; step++) await act(flush);
}
async function click(element: Element | null | undefined) {
  if (!element) throw new Error("Missing element");
  await act(async () => (element as HTMLElement).click());
  await settle();
}
const open = () => click(host.querySelector('[data-testid="models-in-use"] button'));
const rowTexts = () =>
  [...host.querySelectorAll('[data-testid="models-in-use-row"]')].map((row) => row.textContent);
async function pick(label: string, option: string) {
  await click(host.querySelector(`button[aria-label="${label}"]`));
  let found = [...document.querySelectorAll('[role="option"]')].find((entry) =>
    entry.textContent?.startsWith(option),
  );
  if (!found) {
    const router = [...document.querySelectorAll('[role="option"]')].find((entry) =>
      entry.getAttribute("aria-label")?.startsWith("OpenRouter"),
    );
    if (router) {
      await click(router);
      found = [...document.querySelectorAll('[role="option"]')].find((entry) =>
        entry.textContent?.startsWith(option),
      );
    }
  }
  await click(found);
}

it("keeps an inherited shared model distinct from a personal connection", async () => {
  const provider = "openai-compatible";
  clients.a.me.mockResolvedValue({
    defaultProvider: provider,
    defaultModel: "shared",
    defaultCredentialId: null,
  });
  clients.a["models/credentials"].mockResolvedValue([
    {
      id: "mine",
      provider,
      label: "Mine",
      hasKey: true,
      enabledModelIds: ["shared"],
      modelLabels: { shared: "Personal" },
    },
  ]);
  clients.a["bots/list"].mockResolvedValue([bot("b1", "Scout")]);
  clients.a["routines/listForMentions"].mockResolvedValue([
    { botId: "b1", routines: [routine("r1", "Report")] },
  ]);
  await render("space");
  await open();
  expect(rowTexts()).toEqual(["ScoutsharedFollows main model", "ReportsharedFollows bot"]);
});

it("names the same model ID from the bot's pinned server and the routine's preferred server", async () => {
  const provider = "openai-compatible";
  clients.a["models/credentials"].mockResolvedValue(
    ["East", "West"].map((id, index) => ({
      id,
      provider,
      label: id,
      isDefault: index === 0,
      hasKey: true,
      modelId: "shared",
      enabledModelIds: ["shared"],
      modelSettings: { shared: { reasoning: index === 0 } },
      modelLabels: { shared: `${id} Chat` },
    })),
  );
  const model = { modelProvider: provider, modelId: "shared" };
  clients.a["bots/list"].mockResolvedValue([
    bot("b1", "Scout", { ...model, modelCredentialId: "West" }),
    bot("b2", "Shared", { ...model, modelCredentialId: "another-member" }),
    bot("b3", "Unpinned", model),
  ]);
  clients.a["routines/listForMentions"].mockResolvedValue([
    { botId: "b1", routines: [routine("r1", "Report", model)] },
  ]);
  await render("space");
  await open();
  expect(host.querySelector('[aria-label="Shared options"]')).not.toBeNull();
  expect(host.querySelector('[aria-label="Scout options"]')).toBeNull();
  for (const name of ["Unpinned", "Shared"]) {
    await click(host.querySelector(`button[aria-label="Change model for ${name}"]`));
    const command = document.querySelector("[cmdk-root]")!;
    await act(async () => {
      command.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await settle();
    expect(clients.a["bots/update"]).not.toHaveBeenCalled();
  }
  await pick("Change model for Shared", "East Chat");
  expect(clients.a["bots/update"]).toHaveBeenCalledWith({
    botId: "b2",
    ...model,
    modelCredentialId: "East",
    thinkingLevel: null,
  });
  expect(rowTexts()).toEqual([
    "ScoutWest Chat",
    "ReportEast Chat",
    "SharedEast Chat",
    "UnpinnedEast Chat",
  ]);
});

it("can follow the main model even when the bot already pins that same server and model", async () => {
  const provider = "openai-compatible";
  clients.a.me.mockResolvedValue({
    defaultProvider: provider,
    defaultModel: "shared",
    defaultCredentialId: "West",
  });
  clients.a["models/credentials"].mockResolvedValue([
    {
      id: "West",
      provider,
      label: "West",
      isDefault: true,
      hasKey: true,
      modelId: "shared",
      enabledModelIds: ["shared"],
    },
  ]);
  clients.a["bots/list"].mockResolvedValue([
    bot("b1", "Scout", { modelProvider: provider, modelId: "shared", modelCredentialId: "West" }),
  ]);
  await render("space");
  await open();
  await pick("Change model for Scout", "Follow main model");
  expect(clients.a["bots/update"]).toHaveBeenCalledWith({
    botId: "b1",
    modelProvider: null,
    modelId: null,
    modelCredentialId: null,
    thinkingLevel: null,
  });
});

it.each([
  ["legacy", { modelId: "other" }],
  ["removed", { modelId: "other", enabledModelIds: ["other"] }],
  [
    "display-only",
    {
      modelId: "shared",
      enabledModelIds: ["other"],
      displayOnlyModelId: "shared",
      preferenceModelId: "other",
    },
  ],
] as const)("keeps a %s pin on Enter when another server offers the ID", async (_, saved) => {
  const provider = "openai-compatible";
  clients.a["models/credentials"].mockResolvedValue([
    { id: "legacy", provider, label: "Legacy", hasKey: true, ...saved },
    {
      id: "new",
      provider,
      label: "New",
      hasKey: true,
      modelId: "shared",
      enabledModelIds: ["shared"],
    },
  ]);
  clients.a["bots/list"].mockResolvedValue([
    bot("b1", "Scout", { modelProvider: provider, modelId: "shared", modelCredentialId: "legacy" }),
  ]);
  await render("space");
  await open();
  await click(host.querySelector('button[aria-label="Change model for Scout"]'));
  const command = document.querySelector("[cmdk-root]")!;
  await act(async () => {
    command.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  await settle();
  expect(clients.a["bots/update"]).not.toHaveBeenCalled();
});

it("repairs a restored bot pin when only another server still offers its model", async () => {
  const provider = "openai-compatible";
  clients.a["models/credentials"].mockResolvedValue([
    {
      id: "West",
      provider,
      label: "West",
      isDefault: false,
      hasKey: true,
      modelId: "other",
      enabledModelIds: ["other"],
    },
    {
      id: "East",
      provider,
      label: "East",
      isDefault: true,
      hasKey: true,
      modelId: "shared",
      enabledModelIds: ["shared"],
      modelLabels: { shared: "East Chat" },
    },
  ]);
  const model = { modelProvider: provider, modelId: "shared" };
  clients.a["bots/list"].mockResolvedValue([
    bot("b1", "Scout", { ...model, modelCredentialId: "West" }),
  ]);
  await render("space");
  await open();
  await pick("Change model for Scout", "East Chat");
  expect(clients.a["bots/update"]).toHaveBeenCalledWith({
    botId: "b1",
    ...model,
    modelCredentialId: null,
    thinkingLevel: null,
  });
});

it("reads nothing until opened, then lists each Space's bots and routines with their source", async () => {
  clients.a["bots/list"].mockResolvedValue([
    bot("b1", "Archie"),
    bot("b2", "Scout", { modelProvider: "openrouter", modelId: "chat", modelCredentialId: "key" }),
  ]);
  clients.a["routines/listForMentions"].mockResolvedValue([
    {
      botId: "b1",
      routines: [
        routine("r1", "Digest"),
        routine("r2", "Report", { modelProvider: "openrouter", modelId: "chat" }),
      ],
    },
    { botId: "b2", routines: [routine("r3", "Watch")] },
  ]);
  clients.b["bots/list"].mockResolvedValue([bot("b3", "Helper")]);
  await render();
  expect(clients.a["bots/list"]).not.toHaveBeenCalled();
  expect(clients.a["spaces/list"]).not.toHaveBeenCalled();

  await open();
  expect(
    [...host.querySelectorAll('[data-testid="models-in-use-space-name"]')].map(
      (node) => node.textContent,
    ),
  ).toEqual(["Home", "Work"]);
  expect(rowTexts()).toEqual([
    "ArchieMiniFollows main model",
    "DigestMiniFollows bot",
    "ReportChat",
    "ScoutChat",
    "WatchChatFollows bot",
    "HelperMiniFollows main model",
  ]);
  expect(clients.a["routines/listForMentions"]).toHaveBeenCalledWith({ botIds: ["b1", "b2"] });
});

it("leaves out bots and routines the member cannot change", async () => {
  clients.a["bots/list"].mockResolvedValue([
    bot("b1", "Archie"),
    bot("b2", "Diary", { conversationMode: "private", canChangeConversationMode: false }),
    bot("b3", "Mine", { conversationMode: "private", canChangeConversationMode: true }),
    bot("b4", "Old", { archivedAt: "2026-01-01T00:00:00.000Z" }),
  ]);
  clients.a["routines/listForMentions"].mockResolvedValue([
    {
      botId: "b1",
      routines: [routine("r1", "Digest"), routine("r2", "Theirs", { editable: false })],
    },
  ]);
  await render("space");
  await open();
  expect(clients.a["spaces/list"]).not.toHaveBeenCalled();
  expect(rowTexts().map((text) => text?.split("Mini")[0])).toEqual(["Archie", "Digest", "Mine"]);
  expect(clients.a["routines/listForMentions"]).toHaveBeenCalledWith({ botIds: ["b1", "b3"] });
});

it("changes a routine's and a bot's model through their own update calls", async () => {
  clients.a["bots/list"].mockResolvedValue([bot("b1", "Archie")]);
  clients.a["routines/listForMentions"].mockResolvedValue([
    {
      botId: "b1",
      routines: [routine("r1", "Digest", { modelProvider: "openrouter", modelId: "chat" })],
    },
  ]);
  await render("space");
  await open();

  await pick("Change model for Digest", "Follow bot");
  expect(clients.a["routines/update"]).toHaveBeenCalledWith({
    routineId: "r1",
    modelProvider: null,
    modelId: null,
    thinkingLevel: null,
  });

  await pick("Change model for Archie", "Chat");
  expect(clients.a["bots/update"]).toHaveBeenCalledWith({
    botId: "b1",
    modelProvider: "openrouter",
    modelId: "chat",
    // One connection for the provider, so the bot is not pinned to it.
    modelCredentialId: null,
    thinkingLevel: null,
  });
});

it("offers a thinking level only where the model has levels, and saves it", async () => {
  clients.a["bots/list"].mockResolvedValue([
    bot("b1", "Archie", { modelProvider: "openrouter", modelId: "chat", thinkingLevel: "low" }),
    bot("b2", "Scout"),
  ]);
  await render("space");
  await open();
  expect(rowTexts()[0]).toContain("Thinking: Low");
  // Scout follows the main model, which has no levels.
  expect(host.querySelector('button[aria-label="Scout options"]')).toBeNull();

  await click(host.querySelector('button[aria-label="Archie options"]'));
  await click(
    [...document.querySelectorAll('[role="menuitem"]')].find((n) => n.textContent === "Thinking"),
  );
  await click(
    [...document.querySelectorAll('[role="menuitemradio"]')].find((n) => n.textContent === "High"),
  );
  expect(clients.a["bots/update"]).toHaveBeenCalledWith({ botId: "b1", thinkingLevel: "high" });
});

it("saves two different bots even if the first update is still pending", async () => {
  clients.a["bots/list"].mockResolvedValue([bot("b1", "Archie"), bot("b2", "Scout")]);
  const first = deferred();
  clients.a["bots/update"].mockReturnValueOnce(first.promise);
  await render("space");
  await open();
  await pick("Change model for Archie", "Chat");
  await pick("Change model for Scout", "Chat");
  const ids = clients.a["bots/update"].mock.calls.map(([patch]) => patch.botId);
  await act(async () => first.resolve());
  expect(ids).toEqual(["b1", "b2"]);
});

it("keeps only the locked Space's bots and routines read-only, even for its owner", async () => {
  clients.a["spacePolicy/get"].mockResolvedValue({
    canEdit: true,
    model: { provider: "openrouter", modelId: "chat" },
    membersCreateBots: true,
    allowedTools: null,
  });
  clients.a["bots/list"].mockResolvedValue([bot("b1", "Archie")]);
  clients.a["routines/listForMentions"].mockResolvedValue([
    { botId: "b1", routines: [routine("r1", "Digest")] },
  ]);
  clients.b["bots/list"].mockResolvedValue([bot("b2", "Scout")]);
  await render();
  await open();
  const locked = host.querySelector('[data-testid="models-in-use-space-a"]')!;
  const rows = locked.querySelectorAll('[data-testid="models-in-use-row"]');
  expect([...rows].map((row) => row.textContent)).toEqual([
    "ArchieChatSet by this Space",
    "DigestChatSet by this Space",
  ]);
  expect(locked.querySelector("button")).toBeNull();
  await pick("Change model for Scout", "Chat");
  expect(clients.b["bots/update"]).toHaveBeenCalledWith(expect.objectContaining({ botId: "b2" }));
});

it("waits for Space policy before offering edits", async () => {
  const policy = deferred<null>();
  clients.a["spacePolicy/get"].mockReturnValueOnce(policy.promise);
  clients.a["bots/list"].mockResolvedValue([bot("b1", "Archie")]);
  await render("space");
  await open();
  expect(rowTexts()).toEqual([]);
  await act(async () => policy.resolve(null));
  await settle();
  expect(rowTexts()).toHaveLength(1);
});

it("changes routine thinking without restoring a stale model", async () => {
  clients.a["bots/list"].mockResolvedValue([bot("b1", "Archie")]);
  clients.a["routines/listForMentions"].mockResolvedValue([
    {
      botId: "b1",
      routines: [routine("r1", "Digest", { modelProvider: "openrouter", modelId: "chat" })],
    },
  ]);
  await render("space");
  await open();
  await click(host.querySelector('button[aria-label="Digest options"]'));
  await click(
    [...document.querySelectorAll('[role="menuitem"]')].find((n) => n.textContent === "Thinking"),
  );
  await click(
    [...document.querySelectorAll('[role="menuitemradio"]')].find((n) => n.textContent === "High"),
  );
  expect(clients.a["routines/update"]).toHaveBeenCalledWith({
    routineId: "r1",
    thinkingLevel: "high",
  });
});

it("keeps disconnected choices editable without displaying private model IDs", async () => {
  clients.a["models/credentials"].mockResolvedValue([]);
  clients.a["models/list"].mockResolvedValue([]);
  const saved = { modelProvider: "openrouter", modelId: "unlisted" };
  clients.a["bots/list"].mockResolvedValue([bot("b1", "Archie", saved)]);
  clients.a["routines/listForMentions"].mockResolvedValue([
    { botId: "b1", routines: [routine("r1", "Digest", saved)] },
  ]);
  await render("space");
  await open();
  expect(rowTexts().join(" ")).not.toContain(saved.modelId);
  await pick("Change model for Digest", "Follow bot");
  await pick("Change model for Archie", "Follow main model");
  expect(clients.a["routines/update"]).toHaveBeenCalledWith(
    expect.objectContaining({ modelId: null }),
  );
  expect(clients.a["bots/update"]).toHaveBeenCalledWith(expect.objectContaining({ modelId: null }));
});

it("does not use a personal connection's reasoning settings for an inherited organization model", async () => {
  clients.a.me.mockResolvedValue({ defaultProvider: "openrouter", defaultModel: "chat" });
  clients.a["models/list"].mockResolvedValue([
    {
      ...catalog[0],
      thinkingLevels: [],
      defaultCapabilities: { reasoning: false, thinkingLevels: ["high"] },
    },
  ]);
  clients.a["models/credentials"].mockResolvedValue([
    { ...credentials[0], modelSettings: { chat: { reasoning: true } } },
  ]);
  clients.a["bots/list"].mockResolvedValue([
    bot("b1", "Archie"),
    bot("b2", "Scout", { modelProvider: "openrouter", modelId: "chat", modelCredentialId: "key" }),
  ]);
  await render("space");
  await open();
  expect(host.querySelector('button[aria-label="Archie options"]')).toBeNull();
  expect(host.querySelector('button[aria-label="Scout options"]')).not.toBeNull();
});

it("offers hosted-only models to bots but requires a connection for routine pins", async () => {
  clients.a["models/credentials"].mockResolvedValue([]);
  clients.a["models/list"].mockResolvedValue([{ ...catalog[0], managed: true }]);
  clients.a["bots/list"].mockResolvedValue([bot("b1", "Archie")]);
  clients.a["routines/listForMentions"].mockResolvedValue([
    { botId: "b1", routines: [routine("r1", "Digest")] },
  ]);
  await render("space");
  await open();
  await pick("Change model for Archie", "Chat");
  await click(host.querySelector('button[aria-label="Change model for Digest"]'));
  expect(
    [...document.querySelectorAll('[role="option"]')].some((row) =>
      row.textContent?.startsWith("Chat"),
    ),
  ).toBe(false);
});

it("shows inherited thinking without turning it into a routine override", async () => {
  const model = { provider: "openrouter", modelId: "chat" };
  clients.a.me.mockResolvedValue({ defaultProvider: model.provider, defaultModel: model.modelId });
  clients.a["models/role"].mockResolvedValue({ primary: { ...model, thinkingLevel: "high" } });
  clients.a["bots/list"].mockResolvedValue([bot("b1", "Archie")]);
  clients.a["routines/listForMentions"].mockResolvedValue([
    { botId: "b1", routines: [routine("r1", "Digest")] },
  ]);
  await render("space");
  await open();
  expect(rowTexts().filter((text) => text?.includes("Thinking: High"))).toHaveLength(2);
  expect(host.querySelector('button[aria-label="Digest options"]')).toBeNull();
  clients.a["spacePolicy/get"].mockResolvedValue({ model });
  clients.a["bots/list"].mockResolvedValue([bot("b1", "Archie", { thinkingLevel: "low" })]);
  await open();
  await open();
  expect(rowTexts().filter((text) => text?.includes("Thinking: Low"))).toHaveLength(2);
  expect(host.querySelector('button[aria-label="Archie options"]')).toBeNull();
  clients.a["spacePolicy/get"].mockResolvedValue({ model: { ...model, modelId: "mini" } });
  clients.a["bots/list"].mockResolvedValue([
    bot("b1", "Archie", {
      modelProvider: model.provider,
      modelId: model.modelId,
      thinkingLevel: "low",
    }),
  ]);
  await open();
  await open();
  expect(rowTexts()).toHaveLength(2);
  expect(rowTexts().join(" ")).not.toContain("Thinking:");
});

it("shows No model on inherited rows while the member still needs a main model", async () => {
  clients.a.me.mockResolvedValue({
    defaultProvider: "openrouter",
    defaultModel: "mini",
    needsModel: true,
  });
  clients.a["bots/list"].mockResolvedValue([
    bot("b1", "Archie"),
    bot("b2", "Scout", { modelProvider: "openrouter", modelId: "chat", modelCredentialId: "key" }),
  ]);
  clients.a["routines/listForMentions"].mockResolvedValue([
    { botId: "b1", routines: [routine("r1", "Digest")] },
  ]);
  await render("space");
  await open();
  expect(rowTexts()).toEqual([
    "ArchieNo modelFollows main model",
    "DigestNo modelFollows bot",
    "ScoutChat",
  ]);
});

it("updates inherited thinking when only the main model's level changes", async () => {
  const model = { provider: "openrouter", modelId: "chat" };
  clients.a.me.mockResolvedValue({ defaultProvider: model.provider, defaultModel: model.modelId });
  clients.a["models/role"].mockResolvedValue({ primary: { ...model, thinkingLevel: "high" } });
  clients.a["bots/list"].mockResolvedValue([bot("b1", "Archie")]);
  clients.a["routines/listForMentions"].mockResolvedValue([
    { botId: "b1", routines: [routine("r1", "Digest")] },
  ]);
  await render("space");
  await open();
  expect(rowTexts().filter((text) => text?.includes("Thinking: High"))).toHaveLength(2);

  clients.a["models/role"].mockResolvedValue({ primary: { ...model, thinkingLevel: "low" } });
  await act(() => spaceChanged("preferences", queryClient));
  await settle();
  expect(rowTexts().filter((text) => text?.includes("Thinking: Low"))).toHaveLength(2);
});

it("preserves an unlisted routine pin on Enter and allows an explicit replacement", async () => {
  const provider = "openai-compatible";
  clients.a["models/credentials"].mockResolvedValue([
    { id: "legacy", provider, label: "Legacy", hasKey: true, modelId: "other" },
  ]);
  clients.a["bots/list"].mockResolvedValue([bot("b1", "Scout")]);
  clients.a["routines/listForMentions"].mockResolvedValue([
    {
      botId: "b1",
      routines: [routine("r1", "Report", { modelProvider: provider, modelId: "shared" })],
    },
  ]);
  await render("space");
  await open();
  await click(host.querySelector('[aria-label="Change model for Report"]'));
  await act(async () => {
    document
      .querySelector("[cmdk-root]")!
      .dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  await settle();
  expect(clients.a["routines/update"]).not.toHaveBeenCalled();
  await pick("Change model for Report", "other");
  expect(clients.a["routines/update"]).toHaveBeenCalledWith({
    routineId: "r1",
    modelProvider: provider,
    modelId: "other",
    thinkingLevel: null,
  });
});
