// @vitest-environment ctrl-dom
import { i18n } from "@lingui/core";
import type { ModelCatalogEntry, ModelRoleView as Settings } from "@rakazo/contracts";
import { notifyManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ComponentProps } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spaceChanged } from "../../lib/query/space-changes";

/** Provider rows end with their "Connect" action; models show their name alone. */
const optionName = (entry: Element) =>
  entry.textContent?.replace(/(Connect|Default|Included)$/, "");
const api = vi.hoisted(() => ({
  role: vi.fn(),
  forRole: vi.fn(),
  setRole: vi.fn(),
  organizationConnections: { available: vi.fn(), select: vi.fn() },
}));
const spaceSettings = vi.hoisted(() => ({ overrides: vi.fn(async () => []) }));
vi.mock("../../lib/query/space-rpc", () => {
  const client = { models: api, spaceSettings };
  return { useSpaceRpc: () => client, useBoundSpaceId: () => "space" };
});
vi.mock("../../lib/query/rpc", async (original) => ({
  ...(await original<typeof import("../../lib/query/rpc")>()),
  rpcForSpace: () => ({ models: api, me: vi.fn(), spaceSettings }),
}));

import { ModelRoleSettings } from "./ModelRoleSettings";

const catalog: ModelCatalogEntry[] = [
  {
    provider: "openrouter",
    id: "typesafe/jev-1.14",
    label: "Jev 1.14",
    providerName: "OpenRouter",
    billing: "",
    protocol: "decisions",
  },
  { provider: "openrouter", id: "chat", label: "Chat", providerName: "OpenRouter", billing: "" },
  { provider: "openrouter", id: "mini", label: "Mini", providerName: "OpenRouter", billing: "" },
];
const credentials = [
  {
    id: "key",
    provider: "openrouter",
    label: "OpenRouter",
    isDefault: true,
    hasKey: true,
    modelId: "chat",
  },
];
const jev = { provider: "openrouter", modelId: "typesafe/jev-1.14" };
const chat = { provider: "openrouter", modelId: "chat" };
const mini = { provider: "openrouter", modelId: "mini" };
const deepseek = { id: "deepseek", name: "DeepSeek" };
/** A pick from a connection runs on that connection. */
const pin = <T extends object>(choice: T) => ({ ...choice, credentialId: "key" });
const onConnect = vi.fn();
const onManage = vi.fn();
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let saved: Settings;
let queryClient: QueryClient;
const props = {
  userId: "user",
  spaceId: "space",
  scope: "account" as const,
  credentials,
  title: "Main model",
  defaultLabel: "Deployment default",
  providers: [deepseek],
  providerLabel: (id: string) => (id === "openrouter" ? "OpenRouter" : id),
  onConnect,
  onManage,
};
async function render(extra: Partial<ComponentProps<typeof ModelRoleSettings>> = {}) {
  await act(async () =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <ModelRoleSettings {...props} {...extra} />
      </QueryClientProvider>,
    ),
  );
}
function trigger(label: string) {
  return container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
}
async function click(element: HTMLElement | null | undefined) {
  if (!element) throw new Error("Missing element");
  await act(async () => element.click());
}
/** Opens a model picker and chooses an option by its visible name (drilling into OpenRouter if needed). */
async function pick(label: string, option: string) {
  await click(trigger(label));
  let found = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
    (entry) => optionName(entry) === option,
  );
  if (!found) {
    const router = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((entry) =>
      entry.getAttribute("aria-label")?.startsWith("OpenRouter"),
    );
    if (router) {
      await click(router);
      found = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
        (entry) => optionName(entry) === option,
      );
    }
  }
  if (!found) throw new Error(`Missing option ${option}`);
  await click(found);
}
/** Opens a row's options menu and chooses an item. */
async function menu(name: string, item: string) {
  await click(trigger(`${name} options`));
  const found = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
    (entry) => entry.textContent === item,
  );
  if (!found) throw new Error(`Missing menu item ${item}`);
  await click(found);
}
async function pickThinking(name: string, level: string) {
  await click(
    container.querySelector<HTMLElement>(
      `button[aria-label^="Thinking: "][aria-label$=" (${name})"]`,
    ),
  );
  await click(
    [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find(
      (entry) => entry.textContent === level,
    ),
  );
}
const rows = () =>
  [...container.querySelectorAll('[data-testid^="model-role-row-"]')].map(
    (row) => row.querySelector("button")?.textContent,
  );
beforeEach(() => {
  notifyManager.setScheduler((callback) => callback());
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  i18n.loadAndActivate({ locale: "en", messages: {} });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  Element.prototype.scrollIntoView = () => undefined;
  saved = { primary: null, backups: [] };
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  onConnect.mockReset();
  onManage.mockReset();
  api.role.mockReset().mockImplementation(async () => saved);
  api.forRole.mockReset().mockResolvedValue(catalog);
  let organizationModel: string | null = null;
  api.organizationConnections.available.mockReset().mockImplementation(async () => ({
    connections: [{ id: "team", provider: "openrouter", modelId: "mini", label: "Team model" }],
    selectedId: organizationModel,
    canManage: false,
  }));
  api.organizationConnections.select.mockReset().mockImplementation(async ({ id }) => {
    organizationModel = id;
    return { ok: true };
  });
  api.setRole
    .mockReset()
    .mockImplementation(async ({ role, expectedUserId: _u, scope: _s, ...patch }) => {
      // Choosing a main model replaces the organization model, as the server does.
      if (role === "main" && "primary" in patch) organizationModel = null;
      saved = { ...saved, ...patch };
      return saved;
    });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});
describe("shared role editor", () => {
  async function renderRoles() {
    await act(async () =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <ModelRoleSettings {...props} />
          <ModelRoleSettings {...props} modelRole="approval" title="Approval model" />
          <ModelRoleSettings {...props} modelRole="computer" title="Computer model" />
        </QueryClientProvider>,
      ),
    );
  }

  it("shares the main and computer catalogue in flight and reuses fresh catalogues on remount", async () => {
    await renderRoles();
    expect(api.forRole.mock.calls.map(([input]) => input.role).sort()).toEqual([
      "approval",
      "main",
    ]);

    await act(async () => root.unmount());
    root = createRoot(container);
    await renderRoles();
    expect(api.forRole).toHaveBeenCalledTimes(2);
  });

  it("recovers both rows when a retry of their shared catalogue succeeds", async () => {
    api.forRole.mockImplementation(async ({ role }) => {
      if (role === "approval") return catalog;
      throw new Error("Request timed out");
    });
    await renderRoles();
    const computer = container.querySelector('[data-testid="model-role-computer"]');
    await vi.waitFor(() => expect(computer?.textContent).toContain("Request timed out"));

    api.forRole.mockResolvedValue(catalog);
    const main = container.querySelector('[data-testid="model-role-main"]');
    await click(
      [...main!.querySelectorAll("button")].find((button) => button.textContent === "Retry"),
    );
    await vi.waitFor(() => {
      expect(computer?.textContent).not.toContain("Request timed out");
      expect(trigger("Change Computer model")?.disabled).toBe(false);
    });
  });

  it("leaves Enter on the picker's Back to the button", async () => {
    await render({ modelRole: "approval", title: "Approval model" });
    await click(trigger("Change Approval model"));
    await click(document.querySelector<HTMLElement>('[role="option"][aria-label^="OpenRouter"]'));
    const back = document.querySelector<HTMLButtonElement>("button:has(svg.lucide-chevron-left)")!;
    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    await act(async () => {
      back.dispatchEvent(enter);
    });
    expect(api.setRole).not.toHaveBeenCalled();
    expect(enter.defaultPrevented).toBe(false);
  });

  it("selects an approval model through an existing connection and removes it back to the default", async () => {
    await render({ modelRole: "approval", title: "Approval model" });
    expect(container.querySelector('[data-testid="model-role-default"]')?.textContent).toContain(
      "Deployment default",
    );
    expect(trigger("Add fallback")).toBeNull();
    await pick("Change Approval model", "Jev 1.14");
    expect(api.setRole).toHaveBeenLastCalledWith(
      expect.objectContaining({
        role: "approval",
        expectedUserId: "user",
        primary: pin(jev),
        backups: [],
      }),
      { context: { spaceId: "space" } },
    );
    expect(rows()).toEqual(["Jev 1.14OpenRouter"]);
    expect(trigger("Add fallback")).not.toBeNull();
    await menu("Jev 1.14", "Remove");
    expect(saved.primary).toBeNull();
    expect(container.querySelector('[data-testid="model-role-default"]')).not.toBeNull();
    expect(trigger("Add fallback")).toBeNull();
  });
  it.each(["deployment-a", "custom"])(
    "shows the connected name for %s in the role and menu",
    async (modelId) => {
      const choice = { provider: "openai-compatible", modelId };
      api.forRole.mockResolvedValue([
        {
          provider: choice.provider,
          id: "custom",
          label: "Custom model",
          placeholder: true,
          billing: "",
        },
      ]);
      saved = { primary: pin(choice), backups: [] };
      await render({
        credentials: [
          {
            ...credentials[0]!,
            ...choice,
            enabledModelIds: [choice.modelId],
            modelLabels: { [modelId]: "Local Chat" },
          },
        ],
      });
      expect(trigger("Change Local Chat")?.textContent).toContain("Local Chat");
      await click(trigger("Change Local Chat"));
      expect([...document.querySelectorAll('[role="option"]')].map(optionName)).toContain(
        "Local Chat",
      );
    },
  );

  it("runs the main model on an organization model until another model is picked", async () => {
    saved = { primary: pin(chat), backups: [] };
    await render();
    await pick("Change Chat", "Team model");
    await vi.waitFor(() =>
      expect(trigger("Change Main model")?.textContent).toContain("Team model"),
    );
    expect(api.organizationConnections.select).toHaveBeenCalledWith({ id: "team" });
    expect(api.setRole).not.toHaveBeenCalled();

    await pick("Change Main model", "Mini");
    await vi.waitFor(() => expect(rows()).toEqual(["MiniOpenRouter"]));
    expect(api.organizationConnections.select).toHaveBeenCalledTimes(1);
  });
  it("shows the organization model a member runs on without choosing it", async () => {
    api.organizationConnections.available.mockResolvedValue({
      connections: [{ id: "team", provider: "openrouter", modelId: "mini", label: "Team model" }],
      selectedId: null,
      defaultId: "team",
      canManage: false,
    });
    await render();
    await vi.waitFor(() =>
      expect(trigger("Change Main model")?.textContent).toContain("Team model"),
    );
    // There is no choice to remove.
    expect(trigger("Team model options")).toBeNull();
  });
  it("shows the new main model after another session replaces the organization model", async () => {
    saved = { primary: pin(chat), backups: [] };
    await api.organizationConnections.select({ id: "team" });
    await render();
    await vi.waitFor(() =>
      expect(trigger("Change Main model")?.textContent).toContain("Team model"),
    );

    saved = { primary: pin(mini), backups: [] };
    await api.organizationConnections.select({ id: null });
    await act(async () => spaceChanged("preferences", queryClient));

    await vi.waitFor(() => expect(rows()).toEqual(["MiniOpenRouter"]));
  });
  it("leaves organization models out of the account's list while the Space keeps its own", async () => {
    spaceSettings.overrides.mockResolvedValueOnce(["models"] as never);
    await api.organizationConnections.select({ id: "team" });
    saved = { primary: pin(chat), backups: [] };
    await render();
    await click(trigger("Change Chat"));
    const names = [...document.querySelectorAll('[role="option"]')].map(optionName);
    expect(names).not.toContain("Team model");
    expect(container.querySelector('[data-testid="model-role-organization"]')).toBeNull();
  });
  it("does not show the unconfigured label before the first load", async () => {
    const hold = new Promise<never>(() => undefined);
    api.role.mockReturnValue(hold);
    api.forRole.mockReturnValue(hold);
    await render();
    expect(container.textContent).not.toContain("Deployment default");
  });
  it("reopens on the cached list while it refreshes", async () => {
    saved = { primary: chat, backups: [mini] };
    await render();
    expect(rows()).toEqual(["ChatOpenRouter", "MiniOpenRouter"]);
    await act(async () => root.unmount());
    root = createRoot(container);
    const hold = new Promise<never>(() => undefined);
    api.role.mockReturnValue(hold);
    api.forRole.mockReturnValue(hold);
    const loads = api.role.mock.calls.length;
    await render();
    expect(rows()).toEqual(["ChatOpenRouter", "MiniOpenRouter"]);
    expect(api.role.mock.calls.length).toBe(loads + 1);
  });
  it("uses the same add, order and remove controls for main and approval fallbacks", async () => {
    saved = { ...saved, deploymentPrimary: mini };
    await render();
    await pick("Add fallback", "Chat");
    await pick("Add fallback", "Jev 1.14");
    expect(saved.backups).toEqual([pin(chat), pin(jev)]);
    await menu("Jev 1.14", "Move up");
    expect(saved.backups).toEqual([pin(jev), pin(chat)]);
    await menu("Chat", "Remove");
    expect(saved).toEqual({ primary: null, backups: [pin(jev)], deploymentPrimary: mini });
    expect(api.setRole).toHaveBeenLastCalledWith(
      expect.objectContaining({ role: "main" }),
      expect.anything(),
    );
  });
  it("promotes a fallback with Move up by saving the primary and fallbacks together", async () => {
    saved = { primary: chat, backups: [jev, mini] };
    await render();
    await menu("Jev 1.14", "Move up");
    expect(api.setRole).toHaveBeenCalledTimes(1);
    expect(api.setRole).toHaveBeenLastCalledWith(
      expect.objectContaining({ primary: jev, backups: [chat, mini] }),
      expect.anything(),
    );
    expect(rows().map((row) => row?.replace(/OpenRouter$/, ""))).toEqual([
      "Jev 1.14",
      "Chat",
      "Mini",
    ]);
  });
  it("promotes the first fallback when the primary is removed", async () => {
    saved = { primary: chat, backups: [jev, mini] };
    await render();
    await menu("Chat", "Remove");
    expect(api.setRole).toHaveBeenLastCalledWith(
      expect.objectContaining({ primary: jev, backups: [mini] }),
      expect.anything(),
    );
  });
  it("moves a dragged row through the list and saves the order once on drop", async () => {
    saved = { primary: chat, backups: [jev, mini] };
    await render();
    const row = (n: number) => container.querySelector(`[data-testid="model-role-row-${n}"]`)!;
    // jsdom has no layout, so every row reads as zero height and the pointer as below its middle.
    const dragEvent = async (target: Element, type: string, clientY = 0) => {
      const event = Object.assign(new Event(type, { bubbles: true, cancelable: true }), {
        dataTransfer: { setDragImage: () => undefined },
        clientY,
      });
      await act(async () => target.dispatchEvent(event));
    };
    await dragEvent(row(3), "dragstart");
    await dragEvent(row(2), "dragover", -1);
    await dragEvent(row(1), "dragover", -1);
    await dragEvent(row(2), "dragover", -1);
    await dragEvent(row(2), "dragover", -1);
    const names = () => rows().map((name) => name?.replace(/OpenRouter$/, ""));
    expect(names()).toEqual(["Mini", "Chat", "Jev 1.14"]);
    expect(api.setRole).not.toHaveBeenCalled();
    await dragEvent(row(1), "drop");
    await dragEvent(row(1), "dragend");
    expect(api.setRole).toHaveBeenCalledTimes(1);
    expect(api.setRole).toHaveBeenLastCalledWith(
      expect.objectContaining({ primary: mini, backups: [chat, jev] }),
      expect.anything(),
    );
    expect(names()).toEqual(["Mini", "Chat", "Jev 1.14"]);
  });
  it("lets any fallback lead the main model, including a deployment-managed one", async () => {
    const managed = { provider: "anthropic", modelId: "claude" };
    api.forRole.mockResolvedValue([
      ...catalog,
      { provider: "anthropic", id: "claude", label: "Claude", billing: "", managed: true },
    ]);
    saved = { primary: chat, backups: [managed, mini] };
    await render();
    await menu("Claude", "Move up");
    expect(api.setRole).toHaveBeenLastCalledWith(
      expect.objectContaining({ primary: managed, backups: [chat, mini] }),
      expect.anything(),
    );
  });
  it("names the deployment's model and resets to it, keeping the fallbacks", async () => {
    saved = { primary: jev, backups: [mini], deploymentPrimary: chat };
    await render({ modelRole: "approval", title: "Approval model" });
    await pick("Change Jev 1.14", "Chat");
    expect(saved).toMatchObject({ primary: null, backups: [mini] });
    expect(container.querySelector('[data-testid="model-role-default"]')?.textContent).toBe(
      "1ChatOpenRouter",
    );
  });
  it("marks a default the deployment pays for as included, in its row and in the picker", async () => {
    saved = { primary: null, backups: [], deploymentPrimary: jev, deploymentIncluded: true };
    await render({ modelRole: "approval", title: "Approval model" });
    expect(container.querySelector('[data-testid="model-role-default"]')?.textContent).toBe(
      "Jev 1.14Included",
    );
    await pick("Change Approval model", "Chat");
    await click(trigger("Change Chat"));
    const options = [...document.querySelectorAll<HTMLElement>('[role="option"]')];
    expect(options[0]?.textContent).toBe("Jev 1.14Included");
  });
  it("leaves a model where the loaded list has it when it is picked again", async () => {
    saved = { primary: chat, backups: [jev] };
    await render();
    await click(trigger("Add fallback"));
    // A reload is still in flight when Mini is picked; it brings Mini in as the main model.
    let finish = () => {};
    api.role.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ primary: pin(mini), backups: [chat, jev] });
        }),
    );
    await render({ credentials: [...credentials] });
    const openRouter = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
      (entry) => entry.getAttribute("aria-label")?.startsWith("OpenRouter"),
    );
    if (openRouter) await click(openRouter);
    const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
      (entry) => optionName(entry) === "Mini",
    );
    expect(option).toBeDefined();
    await act(async () => option?.click());
    await act(async () => finish());
    // Mini stays the main model and is not added a second time as a fallback.
    for (const [patch] of api.setRole.mock.calls) {
      expect(patch.primary?.modelId ?? "mini").toBe("mini");
      expect(
        patch.backups?.filter((entry: { modelId: string }) => entry.modelId === "mini") ?? [],
      ).toHaveLength(0);
    }
  });
  it("replaces a fallback in place without duplicating it", async () => {
    saved = { primary: chat, backups: [jev] };
    await render();
    await pick("Change Jev 1.14", "Mini");
    expect(saved).toEqual({ primary: chat, backups: [pin(mini)] });
  });
  it("hands a not-connected provider to the connect flow and reopens its models once connected", async () => {
    saved = { primary: chat, backups: [] };
    await render();
    await pick("Add fallback", "DeepSeek");
    expect(onConnect).toHaveBeenCalledWith(
      deepseek,
      expect.objectContaining({ makeDefault: false }),
    );
    const intent = onConnect.mock.lastCall?.[1];
    await act(async () => intent.onConnected({ provider: "openrouter", modelId: "mini" }));
    expect(api.setRole).not.toHaveBeenCalled();
    const search = document.querySelector<HTMLInputElement>('input[aria-label="Search models"]');
    expect(search?.value).toBe("OpenRouter");
  });
  it("does not reopen a picker after its model is replaced following a connection", async () => {
    saved = { primary: chat, backups: [] };
    await render();
    await pick("Change Chat", "DeepSeek");
    await act(async () =>
      onConnect.mock.lastCall?.[1].onConnected({ provider: "openrouter", modelId: "chat" }),
    );
    const search = () =>
      document.querySelector<HTMLInputElement>('input[aria-label="Search models"]');
    expect(search()?.value).toBe("OpenRouter");
    const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
      (entry) => optionName(entry) === "Mini",
    );
    await click(option);
    expect(saved.primary).toEqual(expect.objectContaining(mini));
    expect(search()).toBeNull();
  });
  it("makes only the main role's first slot the space default on connect", async () => {
    await render();
    await pick("Change Main model", "DeepSeek");
    expect(onConnect).toHaveBeenLastCalledWith(
      deepseek,
      expect.objectContaining({ makeDefault: true }),
    );
    // The connection itself sets the main model, so the list only reloads and reopens.
    await act(async () =>
      onConnect.mock.lastCall?.[1].onConnected({ provider: "deepseek", modelId: "deepseek-chat" }),
    );
    expect(api.setRole).not.toHaveBeenCalled();
    expect(api.role).toHaveBeenCalledTimes(2);

    await act(async () => root.unmount());
    root = createRoot(container);
    await render({ modelRole: "approval", title: "Approval model" });
    await pick("Change Approval model", "DeepSeek");
    expect(onConnect).toHaveBeenLastCalledWith(
      deepseek,
      expect.objectContaining({ makeDefault: false }),
    );
    await act(async () =>
      onConnect.mock.lastCall?.[1].onConnected({ provider: "deepseek", modelId: "deepseek-chat" }),
    );
    expect(api.setRole).not.toHaveBeenCalled();
    expect(
      document.querySelector<HTMLInputElement>('input[aria-label="Search models"]')?.value,
    ).toBe("deepseek");
  });
  it("manages a connected row's provider and offers thinking only for models that think", async () => {
    api.forRole.mockResolvedValue(
      catalog.map((entry) =>
        entry.id === "chat" ? { ...entry, thinkingLevels: ["off", "low", "high"] } : entry,
      ),
    );
    saved = { primary: { ...chat, thinkingLevel: "high" }, backups: [jev] };
    await render({ thinking: true });
    expect(container.querySelector('button[aria-label="Thinking: High (Chat)"]')?.textContent).toBe(
      "High",
    );
    expect(container.textContent).not.toContain("Thinking:");
    await menu("Chat", "Manage provider");
    expect(onManage).toHaveBeenCalledWith("openrouter", "key");
    expect(
      container.querySelector('button[aria-label^="Thinking: "][aria-label$=" (Jev 1.14)"]'),
    ).toBeNull();
  });
  it("saves the main model's thinking with its list", async () => {
    api.forRole.mockResolvedValue(
      catalog.map((entry) =>
        entry.id === "chat" ? { ...entry, thinkingLevels: ["off", "low", "high"] } : entry,
      ),
    );
    saved = { primary: { ...chat, thinkingLevel: "high" }, backups: [jev] };
    await render({ thinking: true });
    await pickThinking("Chat", "Low");
    expect(api.setRole).toHaveBeenLastCalledWith(
      {
        role: "main",
        expectedUserId: "user",
        scope: "account",
        primary: { ...chat, thinkingLevel: "low" },
      },
      expect.anything(),
    );
  });
  it("saves a fallback's thinking in its place in the list", async () => {
    api.forRole.mockResolvedValue(
      catalog.map((entry) =>
        entry.id === "chat" ? { ...entry, thinkingLevels: ["off", "low", "high"] } : entry,
      ),
    );
    saved = { primary: jev, backups: [chat] };
    await render({ thinking: true });
    const row = container.querySelector('[data-testid="model-role-row-2"]');
    expect(row?.querySelector('button[aria-label="Thinking: High (Chat)"]')?.textContent).toBe(
      "High",
    );
    expect(row?.textContent).not.toContain("Default");
    await pickThinking("Chat", "Low");
    expect(api.setRole).toHaveBeenLastCalledWith(
      {
        role: "main",
        expectedUserId: "user",
        scope: "account",
        backups: [{ ...chat, thinkingLevel: "low" }],
      },
      expect.anything(),
    );
  });
  it("does not replace unseen settings after a failed load and retries", async () => {
    api.role.mockRejectedValueOnce(new Error("offline"));
    await render({ modelRole: "approval", title: "Approval model" });
    expect(trigger("Change Approval model")?.disabled).toBe(true);
    expect(trigger("Add fallback")).toBeNull();
    expect(api.setRole).not.toHaveBeenCalled();
    const retry = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Retry",
    );
    await click(retry);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(trigger("Change Approval model")?.disabled).toBe(false);
  });
  it("retains confirmed settings when a save fails", async () => {
    saved = { primary: null, backups: [chat] };
    api.setRole.mockRejectedValueOnce(new Error("save failed"));
    await render();
    await menu("Chat", "Remove");
    expect(rows()).toEqual(["ChatOpenRouter"]);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("save failed");
  });
});

it("names rows and menus by their connection", async () => {
  api.forRole.mockResolvedValue([
    {
      provider: "anthropic",
      id: "claude",
      label: "Claude",
      providerName: "Anthropic",
      billing: "",
    },
  ]);
  saved = { primary: null, backups: [{ provider: "anthropic", modelId: "claude" }] };
  await render({
    modelRole: "approval",
    title: "Approval model",
    providerLabel: (id) => (id === "anthropic" ? "Claude subscription" : id),
    credentials: [
      {
        id: "subscription",
        provider: "anthropic",
        label: "Anthropic",
        isDefault: true,
        hasKey: true,
        authKind: "oauth",
        modelId: "claude",
      },
    ],
  });
  expect(rows()).toEqual(["ClaudeClaude subscription"]);
  await click(trigger("Claude options"));
  expect(
    [...document.querySelectorAll('[role="menuitem"]')].map((entry) => entry.textContent),
  ).toContain("Manage provider");
});

it("groups models by connection and runs the same model on either account", async () => {
  const work = {
    id: "work",
    provider: "openrouter",
    label: "Work",
    isDefault: false,
    hasKey: true,
  };
  saved = { primary: pin(chat), backups: [] };
  await render({ credentials: [...credentials, work] });
  expect(rows()).toEqual(["ChatOpenRouter"]);
  await click(trigger("Add fallback"));
  expect(
    [...document.querySelectorAll<HTMLElement>('[role="option"]')]
      .map((entry) => entry.getAttribute("aria-label"))
      .filter(Boolean),
  ).toEqual(["OpenRouter", "OpenRouter (Work)"]);
  const workRouter = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
    (entry) => entry.getAttribute("aria-label") === "OpenRouter (Work)",
  );
  await click(workRouter);
  const workChat = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
    (entry) => optionName(entry) === "Chat",
  );
  await click(workChat);
  expect(saved).toEqual({
    primary: pin(chat),
    backups: [{ ...chat, credentialId: "work" }],
  });
  expect(rows()).toEqual(["ChatOpenRouter", "ChatOpenRouter (Work)"]);
  await menu("Chat", "Manage provider");
  expect(onManage).toHaveBeenLastCalledWith("openrouter", "key");
});

it("reads and saves a Space's own list without mixing it with the account's", async () => {
  const lists: Record<string, Settings> = {
    account: { primary: pin(chat), backups: [] },
    space: { primary: pin(mini), backups: [] },
  };
  api.role.mockImplementation(async ({ scope }: { scope: string }) => lists[scope]);
  api.setRole.mockImplementation(
    async ({ role: _r, expectedUserId: _u, scope, ...patch }: Record<string, unknown>) => {
      lists[scope as string] = { ...lists[scope as string]!, ...patch };
      return lists[scope as string];
    },
  );
  await render({ scope: "space" });
  await vi.waitFor(() => expect(rows()).toEqual(["MiniOpenRouter"]));
  expect(api.role).toHaveBeenLastCalledWith(
    { role: "main", expectedUserId: "user", scope: "space" },
    { context: { spaceId: "space" } },
  );
  // Which models a role can use does not depend on whose list it is.
  expect(api.forRole).toHaveBeenLastCalledWith(
    { role: "main", expectedUserId: "user" },
    { context: { spaceId: "space" } },
  );
  await pick("Add fallback", "Jev 1.14");
  expect(api.setRole).toHaveBeenLastCalledWith(
    expect.objectContaining({ scope: "space", backups: [pin(jev)] }),
    { context: { spaceId: "space" } },
  );
  expect(lists.account).toEqual({ primary: pin(chat), backups: [] });

  await render({ scope: "account" });
  await vi.waitFor(() => expect(rows()).toEqual(["ChatOpenRouter"]));
});

it("saves credit and personal routes to the same model without mixing their identities", async () => {
  api.forRole.mockResolvedValue(
    catalog.map((entry) =>
      entry.id === chat.modelId ? { ...entry, creditOfferingId: "offering-example" } : entry,
    ),
  );
  saved = { primary: pin(chat), backups: [] };
  await render();
  await click(trigger("Add fallback"));
  const credit = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
    (entry) =>
      optionName(entry) === "Chat" &&
      entry.closest("[cmdk-group]")?.textContent?.startsWith("Included"),
  );
  await click(credit);
  expect(saved).toEqual({
    primary: pin(chat),
    backups: [{ ...chat, creditOfferingId: "offering-example" }],
  });
  expect(rows()).toEqual(["ChatOpenRouter", "ChatIncluded"]);
  await click(
    container.querySelectorAll<HTMLButtonElement>('button[aria-label="Chat options"]')[1],
  );
  await click(
    [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
      (item) => item.textContent === "Move up",
    ),
  );
  expect(saved.primary).toEqual({ ...chat, creditOfferingId: "offering-example" });
  expect(saved.backups).toEqual([pin(chat)]);
  await click(trigger("Change Chat"));
  await click(
    [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
      (entry) => entry.getAttribute("aria-label") === "OpenRouter",
    ),
  );
  await click(
    [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
      (entry) => optionName(entry) === "Chat",
    ),
  );
  expect(saved.primary).toEqual(pin(chat));
  expect(saved.primary?.creditOfferingId).toBeUndefined();
});

it("names a managed OAuth-only role by its catalog name without a credential", async () => {
  api.forRole.mockResolvedValue([
    {
      provider: "example",
      providerName: "Example",
      subscriptionName: "Example subscription",
      auth: "oauth",
      managed: true,
      id: "model",
      label: "Model",
      billing: "",
    },
  ]);
  saved = { primary: { provider: "example", modelId: "model" }, backups: [] };
  await render({ credentials: [], providerLabel: () => "Example subscription" });
  expect(rows()).toEqual(["ModelExample"]);
  await click(trigger("Change Model"));
  expect(document.body.textContent).not.toContain("Example subscription");
});
