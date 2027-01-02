// @vitest-environment ctrl-dom

import { i18n } from "@lingui/core";
import type { Bot } from "@rakazo/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ComposerModelKeys } from "./composer-model-picker";

vi.mock("../../../lib/query/rpc", () => {
  const rpc = {
    bots: { update: vi.fn(), list: vi.fn(async () => []) },
    models: {
      credentials: vi.fn(async () => [{ provider: "acme", label: "Acme" }]),
      list: vi.fn(async () => [
        { provider: "acme", id: "fast", label: "Fast", thinkingLevels: ["low", "high"] },
        { provider: "acme", id: "smart", label: "Smart" },
        { provider: "acme", id: "steady", label: "Steady", thinkingLevels: ["medium"] },
        { provider: "acme", id: "deep", label: "Deep", thinkingLevels: ["low", "medium", "high"] },
      ]),
    },
    me: vi.fn(async () => ({ defaultProvider: "acme", defaultModel: "fast" })),
    spacePolicy: { get: vi.fn(async () => null) },
  };
  return {
    rpc,
    rpcForSpace: () => rpc,
    createSpaceRpc: () => rpc,
    selectedSpaceId: () => null,
  };
});

const { rpc } = await import("../../../lib/query/rpc");
const { ComposerModelPicker } = await import("./composer-model-picker");

const bot = {
  id: "bot-1",
  modelProvider: null,
  modelId: null,
  thinkingLevel: null,
} as unknown as Bot;

describe("ComposerModelPicker", () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    i18n.load("en", {});
    i18n.activate("en");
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
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it.each([
    ["oauth", "Example Abonnement"],
    ["api_key", "Acme"],
  ])("shows the serving %s connection name in the model list", async (authKind, name) => {
    i18n.load("de", { "Example subscription": "Example Abonnement" });
    i18n.activate("de");
    vi.mocked(rpc.models.credentials).mockResolvedValueOnce([
      { id: "connection", provider: "acme", label: "Acme", authKind, hasKey: true },
    ] as never);
    vi.mocked(rpc.models.list).mockResolvedValueOnce([
      {
        provider: "acme",
        providerName: "Acme",
        subscriptionName: "Example subscription",
        auth: "both",
        id: "fast",
        label: "Fast",
      },
    ] as never);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    act(() =>
      root.render(
        <QueryClientProvider client={client}>
          <ComposerModelPicker bot={bot} onSaved={vi.fn()} onConnect={vi.fn()} open />
        </QueryClientProvider>,
      ),
    );
    await vi.waitFor(() => {
      const option = document.querySelector('[role="option"][aria-label^="Fast"]');
      expect(option?.getAttribute("aria-label")).toBe(`Fast (${name})`);
    });
  });

  it("shows no picker while the Space locks the model", async () => {
    vi.mocked(rpc.spacePolicy.get).mockResolvedValueOnce({
      canEdit: false,
      model: { provider: "acme", modelId: "smart" },
      membersCreateBots: true,
      allowedTools: null,
    } as never);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    act(() =>
      root.render(
        <QueryClientProvider client={client}>
          <ComposerModelPicker bot={bot} onSaved={vi.fn()} onConnect={vi.fn()} />
        </QueryClientProvider>,
      ),
    );
    await vi.waitFor(() => expect(rpc.spacePolicy.get).toHaveBeenCalled());
    await act(async () => {});
    expect(container.querySelector("button")).toBeNull();
  });

  it("names the Space default's model and saves a pick to the bot", async () => {
    const onSaved = vi.fn();
    const updated = { ...bot, modelProvider: "acme", modelId: "smart" };
    vi.mocked(rpc.bots.update).mockResolvedValue(updated as never);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    act(() =>
      root.render(
        <QueryClientProvider client={client}>
          <ComposerModelPicker bot={bot} onSaved={onSaved} onConnect={vi.fn()} />
        </QueryClientProvider>,
      ),
    );

    const trigger = await vi.waitFor(() => {
      const button = container.querySelector<HTMLButtonElement>('button[aria-label^="Model"]');
      if (!button) throw new Error("not rendered yet");
      return button;
    });
    expect(trigger.textContent).toContain("Fast");
    // The Space default's model thinks, so its default level shows too, as one it offers.
    expect(trigger.textContent).toContain("High");

    act(() => trigger.click());
    const smart = await vi.waitFor(() => {
      const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((row) =>
        row.textContent?.includes("Smart"),
      );
      if (!option) throw new Error("list not open");
      return option;
    });
    act(() => smart.click());

    await vi.waitFor(() => expect(onSaved).toHaveBeenCalledWith(updated));
    expect(rpc.bots.update).toHaveBeenCalledWith({
      botId: "bot-1",
      modelProvider: "acme",
      modelId: "smart",
      modelCredentialId: null,
      thinkingLevel: null,
    });
  });

  it.each([
    ["a", "a", undefined],
    ["a", "b", "b"],
    ["b", "a", null],
  ])(
    "selects connection %s to %s without losing an unchanged pin",
    async (initial, picked, expected) => {
      const update = vi.mocked(rpc.bots.update);
      update.mockClear();
      const pinned = {
        ...bot,
        modelProvider: "acme",
        modelId: "fast",
        modelCredentialId: initial,
        thinkingLevel: "low",
      } as Bot;
      update.mockResolvedValue({ ...pinned, modelCredentialId: expected ?? null } as never);
      vi.mocked(rpc.me).mockResolvedValueOnce({
        defaultProvider: "acme",
        defaultModel: "fast",
        defaultCredentialId: "a",
      } as never);
      vi.mocked(rpc.models.credentials).mockResolvedValueOnce([
        { id: "a", provider: "acme", label: "Connection A", hasKey: true, preferenceRank: 0 },
        { id: "b", provider: "acme", label: "Connection B", hasKey: true, preferenceRank: 1 },
      ] as never);
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const onSaved = vi.fn();
      act(() =>
        root.render(
          <QueryClientProvider client={client}>
            <ComposerModelPicker bot={pinned} onSaved={onSaved} onConnect={vi.fn()} open />
          </QueryClientProvider>,
        ),
      );
      const row = await vi.waitFor(() => {
        const option = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(
          (item) =>
            item.getAttribute("aria-label") === `Fast (acme, Connection ${picked.toUpperCase()})`,
        );
        if (!option) throw new Error("Expected exact named connection row");
        return option;
      });
      expect(row.getAttribute("data-checked")).toBe(String(initial === picked));
      await act(async () => row.click());
      if (expected === undefined) {
        expect(update).not.toHaveBeenCalled();
        expect(onSaved).not.toHaveBeenCalled();
        return;
      }
      await vi.waitFor(() =>
        expect(update).toHaveBeenCalledExactlyOnceWith({
          botId: bot.id,
          modelProvider: expected ? "acme" : null,
          modelId: expected ? "fast" : null,
          modelCredentialId: expected,
          thinkingLevel: null,
        }),
      );
    },
  );

  it("opens when its owner asks, as the keyboard shortcut does, and reports closing", async () => {
    const onOpenChange = vi.fn();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    act(() =>
      root.render(
        <QueryClientProvider client={client}>
          <ComposerModelPicker
            bot={bot}
            onSaved={vi.fn()}
            onConnect={vi.fn()}
            open
            onOpenChange={onOpenChange}
          />
        </QueryClientProvider>,
      ),
    );
    const option = await vi.waitFor(() => {
      const row = document.querySelector<HTMLElement>('[role="option"]');
      if (!row) throw new Error("list not open");
      return row;
    });
    act(() => {
      option.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await vi.waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  });

  it("steps to the next thinking level from the keyboard, wrapping at the end", async () => {
    const registered: { keys: ComposerModelKeys | null } = { keys: null };
    const register = (next: ComposerModelKeys | null) => {
      registered.keys = next;
    };
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const render = (current: Bot) =>
      act(() =>
        root.render(
          <QueryClientProvider client={client}>
            <ComposerModelPicker
              bot={current}
              onSaved={vi.fn()}
              onConnect={vi.fn()}
              onKeysChange={register}
            />
          </QueryClientProvider>,
        ),
      );
    vi.mocked(rpc.bots.update).mockResolvedValue({ ...bot, thinkingLevel: "low" } as never);
    render({ ...bot, thinkingLevel: "high" } as Bot);
    await vi.waitFor(() =>
      expect(container.querySelector('button[aria-label^="Model"]')).not.toBeNull(),
    );

    let stepped: boolean | undefined;
    act(() => {
      stepped = registered.keys?.stepThinking();
    });
    expect(stepped).toBe(true);
    await vi.waitFor(() =>
      expect(rpc.bots.update).toHaveBeenLastCalledWith({ botId: "bot-1", thinkingLevel: "low" }),
    );
  });

  it("offers no thinking step for a model without levels", async () => {
    const registered: { keys: ComposerModelKeys | null } = { keys: null };
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    act(() =>
      root.render(
        <QueryClientProvider client={client}>
          <ComposerModelPicker
            bot={{ ...bot, modelProvider: "acme", modelId: "smart" } as Bot}
            onSaved={vi.fn()}
            onConnect={vi.fn()}
            onKeysChange={(next) => {
              registered.keys = next;
            }}
          />
        </QueryClientProvider>,
      ),
    );
    await vi.waitFor(() =>
      expect(container.querySelector('button[aria-label^="Model"]')).not.toBeNull(),
    );
    vi.mocked(rpc.bots.update).mockClear();
    expect(registered.keys?.stepThinking()).toBe(false);
    expect(rpc.bots.update).not.toHaveBeenCalled();
  });

  it("saves Default when a step lands on the default's level, so the bot keeps following it", async () => {
    const registered: { keys: ComposerModelKeys | null } = { keys: null };
    vi.mocked(rpc.bots.update).mockResolvedValue({ ...bot, thinkingLevel: null } as never);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    act(() =>
      root.render(
        <QueryClientProvider client={client}>
          <ComposerModelPicker
            bot={{ ...bot, modelProvider: "acme", modelId: "deep", thinkingLevel: "low" } as Bot}
            onSaved={vi.fn()}
            onConnect={vi.fn()}
            onKeysChange={(next) => {
              registered.keys = next;
            }}
          />
        </QueryClientProvider>,
      ),
    );
    await vi.waitFor(() => expect(registered.keys).not.toBeNull());
    let stepped: boolean | undefined;
    act(() => {
      stepped = registered.keys?.stepThinking();
    });
    expect(stepped).toBe(true);
    await vi.waitFor(() =>
      expect(rpc.bots.update).toHaveBeenLastCalledWith({ botId: "bot-1", thinkingLevel: null }),
    );
  });

  it("keeps a one-level model on its default rather than saving the same level", async () => {
    const registered: { keys: ComposerModelKeys | null } = { keys: null };
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    act(() =>
      root.render(
        <QueryClientProvider client={client}>
          <ComposerModelPicker
            bot={{ ...bot, modelProvider: "acme", modelId: "steady" } as Bot}
            onSaved={vi.fn()}
            onConnect={vi.fn()}
            onKeysChange={(next) => {
              registered.keys = next;
            }}
          />
        </QueryClientProvider>,
      ),
    );
    await vi.waitFor(() =>
      expect(container.querySelector('button[aria-label^="Model"]')).not.toBeNull(),
    );
    vi.mocked(rpc.bots.update).mockClear();
    expect(registered.keys?.stepThinking()).toBe(false);
    expect(rpc.bots.update).not.toHaveBeenCalled();
  });

  it("saves a thinking level from beside the model list", async () => {
    const onSaved = vi.fn();
    const updated = { ...bot, thinkingLevel: "low" };
    vi.mocked(rpc.bots.update).mockResolvedValue(updated as never);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    act(() =>
      root.render(
        <QueryClientProvider client={client}>
          <ComposerModelPicker bot={bot} onSaved={onSaved} onConnect={vi.fn()} />
        </QueryClientProvider>,
      ),
    );
    const trigger = await vi.waitFor(() => {
      const button = container.querySelector<HTMLButtonElement>('button[aria-label^="Model"]');
      if (!button) throw new Error("not rendered yet");
      return button;
    });
    act(() => trigger.click());
    const level = (name: string) =>
      [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
        (row) => row.textContent === name,
      );
    const low = await vi.waitFor(() => {
      const option = level("Low");
      if (!option) throw new Error("thinking levels not shown");
      return option;
    });
    // The level in use is checked: the model's default, while none is saved.
    expect(level("High")?.dataset.checked).toBe("true");
    act(() => low.click());

    await vi.waitFor(() => expect(onSaved).toHaveBeenCalledWith(updated, "low"));
    expect(rpc.bots.update).toHaveBeenLastCalledWith({ botId: "bot-1", thinkingLevel: "low" });
  });

  it("still shows with nothing connected, and offers to connect a model", async () => {
    vi.mocked(rpc.models.credentials).mockResolvedValueOnce([]);
    const onConnect = vi.fn();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    act(() =>
      root.render(
        <QueryClientProvider client={client}>
          <ComposerModelPicker bot={bot} onSaved={vi.fn()} onConnect={onConnect} />
        </QueryClientProvider>,
      ),
    );
    const trigger = await vi.waitFor(() => {
      const button = container.querySelector<HTMLButtonElement>('button[aria-label^="Model"]');
      if (!button) throw new Error("not rendered yet");
      return button;
    });
    act(() => trigger.click());
    const connect = await vi.waitFor(() => {
      const button = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
        (el) => el.textContent === "Connect a model",
      );
      if (!button) throw new Error("no connect button");
      return button;
    });
    act(() => connect.click());
    expect(onConnect).toHaveBeenCalledOnce();
  });

  it("offers Add provider when connected and toasts with Undo on warm-cache switch", async () => {
    const { Toaster, toast } = await import("@rakazo/ui-web");
    toast.dismiss();
    const updated = { ...bot, modelProvider: "acme", modelId: "smart" } as unknown as Bot;
    const restored = {
      ...bot,
      modelProvider: null,
      modelId: null,
      thinkingLevel: "low",
    } as unknown as Bot;
    vi.mocked(rpc.bots.update)
      .mockResolvedValueOnce(updated as never)
      .mockResolvedValueOnce(restored as never);
    const onConnect = vi.fn();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const recent = new Date(Date.now() - 60_000).toISOString();
    const botWithThinking = { ...bot, thinkingLevel: "low" } as unknown as Bot;
    act(() =>
      root.render(
        <QueryClientProvider client={client}>
          <Toaster />
          <ComposerModelPicker
            bot={botWithThinking}
            lastReplyAt={recent}
            onSaved={vi.fn()}
            onConnect={onConnect}
            open
          />
        </QueryClientProvider>,
      ),
    );
    const addProvider = await vi.waitFor(() => {
      const button = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
        (el) => el.textContent === "Add provider",
      );
      if (!button) throw new Error("no add provider button");
      return button;
    });
    const smart = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((row) =>
      row.textContent?.includes("Smart"),
    );
    expect(smart).toBeDefined();
    act(() => smart!.click());
    const undo = await vi.waitFor(() => {
      if (!document.body.textContent?.includes("Prompt cache reset"))
        throw new Error("no cache reset toast");
      const button = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
        (el) => el.textContent === "Undo",
      );
      if (!button) throw new Error("no undo button");
      return button;
    });
    expect(document.querySelector("[data-close-button]")).not.toBeNull();
    act(() => undo.click());
    await vi.waitFor(() =>
      expect(rpc.bots.update).toHaveBeenLastCalledWith({
        botId: "bot-1",
        modelProvider: null,
        modelId: null,
        modelCredentialId: null,
        thinkingLevel: "low",
      }),
    );
    act(() => addProvider.click());
    expect(onConnect).toHaveBeenCalledOnce();
    toast.dismiss();
  });

  it("does not toast when switching models on an idle thread", async () => {
    const { Toaster, toast } = await import("@rakazo/ui-web");
    toast.dismiss();
    const updated = { ...bot, modelProvider: "acme", modelId: "smart" } as unknown as Bot;
    vi.mocked(rpc.bots.update).mockResolvedValueOnce(updated as never);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const stale = new Date(Date.now() - 60 * 60_000).toISOString();
    act(() =>
      root.render(
        <QueryClientProvider client={client}>
          <Toaster />
          <ComposerModelPicker
            bot={bot}
            lastReplyAt={stale}
            onSaved={vi.fn()}
            onConnect={vi.fn()}
            open
          />
        </QueryClientProvider>,
      ),
    );
    const smart = await vi.waitFor(() => {
      const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((row) =>
        row.textContent?.includes("Smart"),
      );
      if (!option) throw new Error("no smart option");
      return option;
    });
    act(() => smart.click());
    await vi.waitFor(() =>
      expect(rpc.bots.update).toHaveBeenCalledWith({
        botId: "bot-1",
        modelProvider: "acme",
        modelId: "smart",
        modelCredentialId: null,
        thinkingLevel: null,
      }),
    );
    expect(document.body.textContent).not.toContain("Prompt cache reset");
    toast.dismiss();
  });

  it("offers unconnected local CLI providers and jumps to their setup when picked", async () => {
    vi.mocked(rpc.models.list).mockResolvedValueOnce([
      {
        provider: "acme",
        providerName: "Acme",
        id: "fast",
        label: "Fast",
        thinkingLevels: ["low", "high"],
      },
      {
        provider: "antigravity-cli",
        providerName: "Gemini (Antigravity CLI)",
        id: "antigravity-cli",
        label: "Gemini (Antigravity CLI)",
        auth: "cli",
        placeholder: true,
        cliSetup: { signInCommand: 'agy acp --gemini-dir "$HOME/.rakazo-antigravity" --login' },
      },
    ] as never);
    const onConnectProvider = vi.fn();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    act(() =>
      root.render(
        <QueryClientProvider client={client}>
          <ComposerModelPicker
            bot={bot}
            onSaved={vi.fn()}
            onConnect={vi.fn()}
            onConnectProvider={onConnectProvider}
            open
          />
        </QueryClientProvider>,
      ),
    );
    const cliOption = await vi.waitFor(() => {
      const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((row) =>
        row.textContent?.includes("Gemini (Antigravity CLI)"),
      );
      if (!option) throw new Error("no CLI provider row");
      return option;
    });
    act(() => cliOption.click());
    expect(onConnectProvider).toHaveBeenCalledWith("antigravity-cli");
  });
});
