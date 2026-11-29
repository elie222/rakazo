// @vitest-environment jsdom

import { i18n } from "@lingui/core";
import { ORPCError } from "@orpc/client";
import type { Bot, BotAvatarSet } from "@rakazo/contracts";
import { deferred, flush } from "@rakazo/core/test-async";
import type * as UiWeb from "@rakazo/ui-web";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../lib/query/rpc", () => {
  const rpc = {
    // No earlier versions of the computer's files to restore.
    computer: { homeVersions: vi.fn(async () => []) },
    bots: {
      get: vi.fn(),
      update: vi.fn(),
      restoreInstructions: vi.fn(),
      // Saved instructions mark the roster stale; nothing here reads it.
      list: vi.fn(async () => []),
      // This server receives no email, so the panel offers no address.
      emailAddress: vi.fn(async () => null),
    },
    voice: { voices: vi.fn().mockResolvedValue([]) },
    models: {
      credentials: vi.fn().mockResolvedValue([]),
      list: vi.fn().mockResolvedValue([]),
    },
    me: vi.fn().mockResolvedValue(null),
  };
  return {
    rpc,
    rpcForSpace: () => rpc,
    createSpaceRpc: () => rpc,
    selectedSpaceId: () => null,
  };
});
vi.mock("@lingui/react/macro", () => {
  const t = (parts: TemplateStringsArray, ...values: unknown[]) =>
    parts.reduce((text, part, index) => `${text}${index > 0 ? values[index - 1] : ""}${part}`, "");
  return { useLingui: () => ({ t }), Trans: ({ children }: { children: ReactNode }) => children };
});
vi.mock("@rakazo/ui-web", async (importOriginal) => {
  const { OptionSelect } = await importOriginal<typeof UiWeb>();
  const { createContext, useContext } = await import("react");
  const PopoverOpen = createContext<(open: boolean) => void>(() => undefined);
  return {
    useCopyText: () => [false, () => {}],
    SectionHeading: ({
      variant: _variant,
      ...props
    }: ComponentProps<"h3"> & { variant?: string }) => <h3 {...props} />,
    Button: ({
      variant: _variant,
      size: _size,
      ...props
    }: ComponentProps<"button"> & { variant?: string; size?: string }) => (
      <button type="button" {...props} />
    ),
    Input: (props: ComponentProps<"input">) => <input {...props} />,
    Textarea: (props: ComponentProps<"textarea">) => <textarea {...props} />,
    OptionSelect,
    Switch: ({
      onCheckedChange,
      checked,
      ...props
    }: ComponentProps<"button"> & {
      checked?: boolean;
      onCheckedChange?: (checked: boolean) => void;
    }) => (
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        onClick={() => onCheckedChange?.(!checked)}
        {...props}
      />
    ),
    DropdownMenu: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    DropdownMenuTrigger: ({ children }: { children: ReactNode }) => (
      <button type="button">{children}</button>
    ),
    DropdownMenuContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    DropdownMenuItem: ({
      variant: _variant,
      ...props
    }: ComponentProps<"button"> & { variant?: string }) => <button type="button" {...props} />,
    Popover: ({
      onOpenChange,
      children,
    }: {
      onOpenChange: (open: boolean) => void;
      children: ReactNode;
    }) => <PopoverOpen.Provider value={onOpenChange}>{children}</PopoverOpen.Provider>,
    PopoverTrigger: (props: ComponentProps<"button">) => {
      const setOpen = useContext(PopoverOpen);
      return <button type="button" {...props} onClick={() => setOpen(true)} />;
    },
    PopoverContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    Command: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    CommandList: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    CommandEmpty: () => null,
    CommandGroup: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    CommandItem: ({
      value,
      onSelect,
      ...props
    }: Omit<ComponentProps<"button">, "onSelect"> & { value: string; onSelect: () => void }) => (
      <button type="button" role="option" data-value={value} onClick={onSelect} {...props} />
    ),
    ListSearchInput: () => null,
  };
});
vi.mock("../../../components/pages/PagesList", () => ({ PagesList: () => null }));
vi.mock("./avatar-studio-popover", () => ({
  AvatarStudioPopover: ({
    value,
    avatarSet,
    onChange,
  }: {
    value: string;
    avatarSet?: BotAvatarSet;
    onChange: (value: string, avatarSet?: BotAvatarSet) => void;
  }) => (
    <>
      <button
        type="button"
        aria-label="Avatar color"
        data-color={value}
        onClick={() => onChange(value === "blue" ? "ink" : "blue")}
      />
      <button
        type="button"
        aria-label="Avatar set"
        data-avatar-set={avatarSet}
        data-color={value}
        onClick={() => onChange("#F97316", avatarSet === "rakazo" ? "organic" : "rakazo")}
      />
    </>
  ),
}));
vi.mock("../../space/ScratchpadSection", () => ({ ScratchpadSection: () => <h3>Open work</h3> }));
vi.mock("../../space/KnowledgeSection", () => ({
  KnowledgeSection: () => <h3>Memory and skills</h3>,
}));

import { spaceQueries } from "../../../lib/query/query";
import { rpc } from "../../../lib/query/rpc";
import { BotSettings } from "./bot-panel";
import { InstructionSettings } from "./instruction-settings";

const longInstructions = "I".repeat(4_000);

function bot(description = "Billing", overrides: Partial<Bot> = {}): Bot {
  return {
    id: "bot-1",
    spaceId: "space-1",
    name: "Ada",
    title: "Helper",
    description,
    instructions: longInstructions,
    color: "ink",
    notifyOnFinish: true,
    pinned: false,
    sectionId: null,
    archivedAt: null,
    unread: false,
    parentBotId: null,
    memoryScope: null,
    threadId: "thread-1",
    preview: "",
    status: "idle",
    runErrorId: null,
    computerMode: "team",
    updatedAt: "2026-09-01T00:00:00.000Z",
    createdAt: "2026-09-01T00:00:00.000Z",
    voiceId: null,
    autoSpeak: false,
    modelProvider: null,
    modelId: null,
    thinkingLevel: null,
    teamChatAmbientEnabled: false,
    teamChatRules: "",
    fleetManagement: true,
    replyMode: "chat",
    disabledBuiltinTools: [],
    webhookConfigured: false,
    spawnKey: null,
    ...overrides,
  };
}

let container: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;
const onSave = vi.fn(
  async (_patch: Parameters<ComponentProps<typeof BotSettings>["onSave"]>[0]) => undefined,
);
const onExport = vi.fn(async () => undefined);

async function render(description = "Billing", overrides: Partial<Bot> = {}, focusModel = 0) {
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <BotSettings
          focusModel={focusModel}
          bot={bot(description, overrides)}
          onSave={onSave}
          onExport={onExport}
          onClear={() => undefined}
        />
      </QueryClientProvider>,
    );
  });
  await act(flush);
}

function descriptionField(): HTMLTextAreaElement {
  const textarea =
    container.querySelector<HTMLTextAreaElement>('textarea[id$="-description"]') ??
    container.querySelector("textarea");
  if (!textarea) throw new Error("Missing description field");
  return textarea;
}

async function setDescription(value: string) {
  const textarea = descriptionField();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
      textarea,
      value,
    );
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

/** Flips Notifications, which saves the whole profile at once. */
async function saveProfile() {
  await act(async () => {
    container.querySelector<HTMLButtonElement>('button[id$="-notify-finish"]')!.click();
  });
}

async function openSettings() {
  await act(async () => settingsButton().click());
}

function settingsButton() {
  return container.querySelector<HTMLButtonElement>(
    '[data-testid="bot-settings-advanced"] button',
  )!;
}

async function openModelPicker() {
  await act(async () =>
    container.querySelector<HTMLButtonElement>('button[id$="-model"]')!.click(),
  );
  return [...container.querySelectorAll<HTMLButtonElement>('[role="option"]')];
}

function thinkingField() {
  return container.querySelector<HTMLElement>('[role="combobox"][id$="-thinking"]')!;
}

async function openOptions(trigger: HTMLElement) {
  await act(async () => trigger.click());
  return [...document.querySelectorAll<HTMLElement>('[role="listbox"] [role="option"]')];
}

async function selectThinking(label: string) {
  const option = (await openOptions(thinkingField())).find((entry) => entry.textContent === label);
  await act(async () => option?.click());
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  onSave.mockReset().mockResolvedValue(undefined);
  onExport.mockReset().mockResolvedValue(undefined);
  vi.mocked(rpc.bots.update).mockReset();
  vi.mocked(rpc.bots.get).mockReset().mockResolvedValue(bot());
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(async () => {
  await act(async () => root.unmount());
  queryClient.clear();
  container.remove();
  vi.unstubAllGlobals();
});

it("shows the profile and folds the settings away", async () => {
  await render("Billing");
  expect(container.querySelector('[data-testid="bot-profile-header"]')?.textContent).toContain(
    "Ada",
  );
  expect(container.querySelector('input[aria-label="Name"]')).toBeNull();
  expect(container.querySelector('[role="tab"]')).toBeNull();
  expect(
    [...container.querySelectorAll("button")].some((button) => button.textContent === "Save"),
  ).toBe(false);
  const settings = document.getElementById(settingsButton().getAttribute("aria-controls")!)!;
  expect(settingsButton().getAttribute("aria-expanded")).toBe("false");
  expect(settings.hidden).toBe(true);
  await openSettings();
  expect(settingsButton().getAttribute("aria-expanded")).toBe("true");
  expect(settings.hidden).toBe(false);
  expect(settings.querySelector('textarea[id$="-instructions"]')).not.toBeNull();
  expect(settings.querySelector('[data-testid="bot-settings-tools"]')).toBeNull();
  const card = settings.firstElementChild!;
  expect(
    [...card.querySelectorAll('label, button[id$="-model"]')].map(
      (node) => node.firstChild?.textContent,
    ),
  ).toEqual(["Model", "Notifications", "Own computer"]);
});

describe("BotSettings model choices", () => {
  it("offers an email address under the name until the bot has one", async () => {
    vi.mocked(rpc.bots.emailAddress).mockResolvedValueOnce({ domain: "bots.test", address: null });
    await render();
    const offer = [...document.querySelectorAll("button")].find(
      (button) => button.textContent === "Get an email address",
    );
    expect(document.querySelector('[data-testid="bot-email"]')).toBeNull();
    await act(async () => offer?.click());
    expect(document.querySelector<HTMLInputElement>('[data-testid="bot-email"] input')?.value).toBe(
      "ada",
    );

    vi.mocked(rpc.bots.emailAddress).mockResolvedValueOnce({
      domain: "bots.test",
      address: "scout@bots.test",
    });
    queryClient.clear();
    await render();
    expect(document.querySelector('[data-testid="bot-email"]')?.textContent).toContain(
      "scout@bots.test",
    );
  });

  it.each([
    ["oauth", "Example Abonnement"],
    ["api_key", "Example"],
  ])("names the serving %s connection in bot settings", async (authKind, name) => {
    i18n.load("de", { "Example subscription": "Example Abonnement" });
    i18n.activate("de");
    vi.mocked(rpc.models.credentials).mockResolvedValueOnce([
      { id: "connection", provider: "example", label: "Example", authKind, hasKey: true },
    ] as never);
    vi.mocked(rpc.models.list).mockResolvedValueOnce([
      {
        provider: "example",
        providerName: "Example",
        subscriptionName: "Example subscription",
        auth: "both",
        id: "model",
        label: "Model",
        billing: "",
      },
    ] as never);
    await render();
    const option = (await openModelPicker()).find((row) => row.dataset.value === "example::model");
    expect(option?.getAttribute("aria-label")).toBe(`Model (${name})`);
  });

  it("submits DeepSeek API ids and does not offer a display label", async () => {
    vi.mocked(rpc.models.credentials).mockResolvedValueOnce([
      {
        id: "cred-deepseek",
        provider: "deepseek",
        label: "DeepSeek",
        hasKey: true,
        isDefault: true,
        modelId: "DeepSeek-V4.1-Flash",
      },
    ]);
    vi.mocked(rpc.models.list).mockResolvedValueOnce([
      {
        provider: "deepseek",
        providerName: "DeepSeek",
        id: "deepseek-flash",
        label: "DeepSeek V4.1 Flash",
        billing: "",
      },
      {
        provider: "deepseek",
        providerName: "DeepSeek",
        id: "deepseek-v4-pro",
        label: "DeepSeek V4 Pro",
        billing: "",
      },
    ]);
    await render();
    await act(() => flush());
    const values = (await openModelPicker()).map((option) => option.dataset.value);
    expect(values).toContain("deepseek::deepseek-flash");
    expect(values).toContain("deepseek::deepseek-v4-pro");
    expect(values).not.toContain("deepseek::DeepSeek-V4.1-Flash");
    expect(values.some((value) => value?.includes("DeepSeek"))).toBe(false);
  });
});

describe("BotSettings thinking options", () => {
  it("preserves saved thinking on a profile save when options are hidden", async () => {
    await render("Billing", {
      modelProvider: "openai-compatible",
      modelId: "beta",
      thinkingLevel: "high",
    });
    await saveProfile();
    expect(onSave.mock.lastCall?.[0]).not.toHaveProperty("thinkingLevel");
  });

  it("shows the thinking levels the bot's own model offers on its connection", async () => {
    i18n.load("en", {});
    i18n.activate("en");
    vi.mocked(rpc.models.credentials).mockResolvedValueOnce([
      {
        id: "newer",
        provider: "openai-compatible",
        label: "Newer",
        hasKey: true,
        isDefault: false,
        enabledModelIds: ["beta"],
        thinkingLevels: ["off"],
      },
      {
        id: "cred-compatible",
        provider: "openai-compatible",
        label: "Local server",
        hasKey: true,
        isDefault: true,
        modelId: "alpha",
        enabledModelIds: ["alpha", "beta"],
        apiProtocol: "anthropic-messages",
        modelSettings: { beta: { reasoning: true } },
      },
    ]);
    await render("Billing", { modelProvider: "openai-compatible", modelId: "beta" });
    await act(() => flush());
    const checked = (await openModelPicker()).find((option) => option.dataset.checked === "true");
    expect(checked?.dataset.value).toBe("openai-compatible::beta");
    expect((await openOptions(thinkingField())).map((option) => option.textContent)).toEqual([
      "Minimal",
      "Low",
      "Medium",
      "High",
    ]);
  });
});

describe("BotSettings model autosave", () => {
  async function renderWithModels() {
    vi.mocked(rpc.models.credentials).mockResolvedValueOnce([
      {
        id: "cred-compatible",
        provider: "openai-compatible",
        label: "Local server",
        hasKey: true,
        isDefault: true,
        modelId: "alpha",
        enabledModelIds: ["alpha", "beta"],
        apiProtocol: "anthropic-messages",
        modelSettings: { beta: { reasoning: true } },
      },
    ]);
    await render("Billing", { modelProvider: "openai-compatible", modelId: "beta" });
    await act(() => flush());
  }

  it("saves a thinking change at once and puts back a refused one", async () => {
    await renderWithModels();
    await selectThinking("High");
    expect(onSave).toHaveBeenCalledTimes(1);
    // The model the bot already has stays off the wire.
    expect(onSave.mock.lastCall?.[0]).toMatchObject({ thinkingLevel: "high" });
    expect(onSave.mock.lastCall?.[0]).not.toHaveProperty("modelProvider");
    expect(onSave.mock.lastCall?.[0]).not.toHaveProperty("modelId");
    onSave.mockRejectedValueOnce(new Error("offline"));
    await selectThinking("Low");
    expect(onSave.mock.lastCall?.[0]).toMatchObject({ thinkingLevel: "low" });
    expect(thinkingField().textContent).toBe("High");
    expect(container.textContent).toContain("offline");
  });

  it("saves a model change at once and puts back a refused one", async () => {
    await renderWithModels();
    const alpha = (await openModelPicker()).find(
      (option) => option.dataset.value === "openai-compatible::alpha",
    );
    await act(async () => alpha!.click());
    expect(onSave.mock.lastCall?.[0]).toMatchObject({
      modelProvider: "openai-compatible",
      modelId: "alpha",
    });
    onSave.mockRejectedValueOnce(new Error("offline"));
    const beta = (await openModelPicker()).find(
      (option) => option.dataset.value === "openai-compatible::beta",
    );
    await act(async () => beta!.click());
    expect(onSave.mock.lastCall?.[0]).toMatchObject({ modelId: "beta" });
    const checked = (await openModelPicker()).find((option) => option.dataset.checked === "true");
    expect(checked?.dataset.value).toBe("openai-compatible::alpha");
    expect(onSave).toHaveBeenCalledTimes(2);
  });

  it("carries the thinking level on a model change even when the level did not move", async () => {
    await renderWithModels();
    const alpha = (await openModelPicker()).find(
      (option) => option.dataset.value === "openai-compatible::alpha",
    );
    await act(async () => alpha!.click());
    // The reset level travels with the model, so a level stored for the old one
    // cannot follow it onto the new pick.
    expect(onSave.mock.lastCall?.[0]).toMatchObject({
      modelProvider: "openai-compatible",
      modelId: "alpha",
      thinkingLevel: null,
    });
  });

  it("carries the thinking reset on a model pick before the model metadata loads", async () => {
    vi.mocked(rpc.models.credentials).mockResolvedValueOnce([
      {
        id: "cred-compatible",
        provider: "openai-compatible",
        label: "Local server",
        hasKey: true,
        isDefault: true,
        modelId: "alpha",
        enabledModelIds: ["alpha", "beta"],
        apiProtocol: "anthropic-messages",
        modelSettings: { beta: { reasoning: true } },
      },
    ]);
    vi.mocked(rpc.models.list).mockResolvedValueOnce([
      {
        provider: "openai-compatible",
        providerName: "Local server",
        id: "alpha",
        label: "Alpha",
        billing: "",
      },
      {
        provider: "openai-compatible",
        providerName: "Local server",
        id: "beta",
        label: "Beta",
        billing: "",
      },
    ]);
    // The Space-default read never lands, so the save runs while the panel
    // still waits for the model metadata.
    const me = deferred<never>();
    vi.mocked(rpc.me).mockReturnValueOnce(me.promise);
    await render("Billing", {
      modelProvider: "openai-compatible",
      modelId: "beta",
      thinkingLevel: "high",
    });
    await act(() => flush());
    const alpha = (await openModelPicker()).find(
      (option) => option.dataset.value === "openai-compatible::alpha",
    );
    await act(async () => alpha!.click());
    // The pick resets the stored level even though the catalog cannot name the
    // new model's levels yet; leaving it unsent would carry Beta's override on.
    expect(onSave.mock.lastCall?.[0]).toMatchObject({
      modelProvider: "openai-compatible",
      modelId: "alpha",
      thinkingLevel: null,
    });
  });

  it("saves a thinking level picked before the metadata once it arrives", async () => {
    vi.mocked(rpc.models.credentials).mockResolvedValueOnce([
      {
        id: "cred-compatible",
        provider: "openai-compatible",
        label: "Local server",
        hasKey: true,
        isDefault: true,
        modelId: "alpha",
        enabledModelIds: ["alpha", "beta"],
        apiProtocol: "anthropic-messages",
        modelSettings: { beta: { reasoning: true } },
      },
    ]);
    // The Space-default read is still running when the level is picked.
    const me = deferred<never>();
    vi.mocked(rpc.me).mockReturnValueOnce(me.promise);
    await render("Billing", { modelProvider: "openai-compatible", modelId: "beta" });
    await act(() => flush());
    await selectThinking("High");
    // The pick waits for the metadata instead of being scheduled unsent.
    expect(onSave).not.toHaveBeenCalled();
    await act(async () => me.resolve(null as never));
    await act(flush);
    expect(onSave).toHaveBeenCalledExactlyOnceWith({ thinkingLevel: "high" });
  });

  it("saves Own computer at once and puts back a refused change", async () => {
    await render();
    const toggle = () => container.querySelector<HTMLButtonElement>('button[id$="-own-computer"]')!;
    await act(async () => toggle().click());
    expect(onSave.mock.lastCall?.[0]).toMatchObject({ computerMode: "dedicated" });
    onSave.mockRejectedValueOnce(new Error("offline"));
    await act(async () => toggle().click());
    expect(onSave.mock.lastCall?.[0]).toMatchObject({ computerMode: "team" });
    expect(toggle().getAttribute("aria-checked")).toBe("true");
  });
});

describe("BotSettings bot management saves", () => {
  it("cannot restore a stale enabled value when another session disables it", async () => {
    await render("Billing", { fleetManagement: true });
    await render("Billing", { fleetManagement: false });
    await saveProfile();
    expect(onSave.mock.lastCall?.[0]).not.toHaveProperty("fleetManagement");
  });

  it("restores the toggle when the immediate save fails", async () => {
    await render("Billing", { fleetManagement: false });
    onSave.mockRejectedValueOnce(new Error("offline"));
    const toggle = container.querySelector<HTMLButtonElement>('button[id$="-fleet-management"]');
    if (!toggle) throw new Error("Missing switch");
    await act(async () => {
      toggle.click();
    });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
  });

  it("shows a failed export instead of leaving it unhandled", async () => {
    await render();
    onExport.mockRejectedValueOnce(Object.assign(new Error("Bad Gateway"), { status: 502 }));
    const exportButton = [...container.querySelectorAll("button")].find(
      (node) => node.textContent === "Export",
    );
    if (!exportButton) throw new Error("Missing export");
    await act(async () => {
      exportButton.click();
    });
    expect(container.textContent).toContain("Could not reach the server");
  });

  it("saves only the bot management toggle, both ways", async () => {
    await render("Billing", { fleetManagement: false });
    const toggle = container.querySelector<HTMLButtonElement>('button[id$="-fleet-management"]');
    if (!toggle) throw new Error("Missing switch");
    await act(async () => toggle.click());
    expect(onSave).toHaveBeenCalledExactlyOnceWith({ fleetManagement: true });
    await act(async () => toggle.click());
    expect(onSave).toHaveBeenLastCalledWith({ fleetManagement: false });
    await saveProfile();
    expect(onSave.mock.lastCall?.[0]).not.toHaveProperty("fleetManagement");
  });
});

describe("BotSettings description saves", () => {
  it("leaves instructions off a save that does not edit the description", async () => {
    await render();
    await saveProfile();
    expect(onSave.mock.calls[0]?.[0]).not.toHaveProperty("description");
    expect(onSave.mock.calls[0]?.[0]).not.toHaveProperty("instructions");
  });

  it("does not resend instructions when the bot prop stays on the old description", async () => {
    await render();
    await setDescription("Invoices");
    await saveProfile();
    expect(onSave.mock.calls[0]?.[0]).toMatchObject({
      description: "Invoices",
    });
    expect(onSave.mock.lastCall?.[0]).not.toHaveProperty("instructions");

    // The parent still passes the description from when the panel opened.
    await render();
    await saveProfile();
    expect(onSave).toHaveBeenCalledTimes(2);
    expect(onSave.mock.calls[1]?.[0]).not.toHaveProperty("description");
    expect(onSave.mock.calls[1]?.[0]).not.toHaveProperty("instructions");
  });

  it("still saves a description edited back to the stale prop value", async () => {
    await render();
    await setDescription("Invoices");
    await saveProfile();
    await render();
    await setDescription("Billing");
    await saveProfile();
    expect(onSave.mock.calls[1]?.[0]).toMatchObject({
      description: "Billing",
    });
    expect(onSave.mock.lastCall?.[0]).not.toHaveProperty("instructions");
  });

  it("keeps the previous description as the baseline when a save fails", async () => {
    onSave.mockRejectedValueOnce(new Error("offline"));
    await render();
    await setDescription("Invoices");
    await saveProfile();
    await saveProfile();
    expect(onSave.mock.calls[1]?.[0]).toMatchObject({
      description: "Invoices",
    });
    expect(onSave.mock.lastCall?.[0]).not.toHaveProperty("instructions");
  });
});

describe("instruction settings refresh", () => {
  const instructions = (shown: Bot) => (
    <QueryClientProvider client={queryClient}>
      <InstructionSettings bot={shown} />
    </QueryClientProvider>
  );
  it("refreshes a saved field against its latest baseline before the parent catches up", async () => {
    const initial = bot();
    vi.mocked(rpc.bots.update).mockResolvedValueOnce({ ...initial, instructions: "Saved edit" });
    await act(async () => {
      root.render(instructions(initial));
    });
    await setDescription("Saved edit");
    await act(async () => {
      descriptionField().dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    });
    await act(async () => {
      root.render(instructions({ ...initial, instructions: "External update" }));
    });
    expect(descriptionField().value).toBe("External update");
    await setDescription("Fresh edit");
    vi.mocked(rpc.bots.update).mockResolvedValueOnce({ ...initial, instructions: "Fresh edit" });
    await act(async () => {
      descriptionField().dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    });
    expect(rpc.bots.update).toHaveBeenLastCalledWith({
      botId: initial.id,
      instructions: "Fresh edit",
      expectedInstructions: "External update",
    });
  });
  it("keeps a dirty draft when run completion refreshes the bot", async () => {
    const initial = bot();
    await act(async () => {
      root.render(instructions(initial));
    });
    await setDescription("Unsaved instructions");
    await act(async () => {
      root.render(instructions({ ...initial, updatedAt: "2026-09-02T00:00:00.000Z" }));
    });
    expect(descriptionField().value).toBe("Unsaved instructions");
  });
  it("saves the original draft baseline after a newer instruction refresh", async () => {
    const initial = bot();
    vi.mocked(rpc.bots.update).mockResolvedValueOnce({
      ...initial,
      instructions: "Unsaved instructions",
    });
    await act(async () => {
      root.render(instructions(initial));
    });
    await setDescription("Unsaved instructions");
    await act(async () => {
      root.render(instructions({ ...initial, instructions: "Newer saved instructions" }));
    });
    await act(async () => {
      descriptionField().dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    });
    expect(rpc.bots.update).toHaveBeenCalledWith({
      botId: initial.id,
      instructions: "Unsaved instructions",
      expectedInstructions: initial.instructions,
    });
  });
  it("reloads the current instructions and baseline after a conflict", async () => {
    const initial = bot();
    vi.mocked(rpc.bots.update).mockRejectedValueOnce(
      new ORPCError("CONFLICT", { message: "Instructions changed" }),
    );
    await act(async () => {
      root.render(instructions(initial));
    });
    await setDescription("Unsaved instructions");
    await act(async () => {
      descriptionField().dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    });
    const reload = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Reload",
    );
    if (!reload) throw new Error("Missing reload action");
    expect(descriptionField().value).toBe("Unsaved instructions");
    await act(async () => {
      descriptionField().dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    });
    expect(rpc.bots.update).toHaveBeenCalledTimes(1);
    vi.mocked(rpc.bots.get)
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({
        ...initial,
        instructions: "Newer saved instructions",
      });
    await act(async () => {
      reload.click();
    });
    expect(descriptionField().value).toBe("Unsaved instructions");
    expect(container.textContent).toContain("Reload");
    await act(async () => {
      reload.click();
    });
    expect(descriptionField().value).toBe("Newer saved instructions");
    vi.mocked(rpc.bots.update).mockResolvedValueOnce({ ...initial, instructions: "Fresh draft" });
    await setDescription("Fresh draft");
    await act(async () => {
      descriptionField().dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    });
    expect(rpc.bots.update).toHaveBeenLastCalledWith({
      botId: initial.id,
      instructions: "Fresh draft",
      expectedInstructions: "Newer saved instructions",
    });
  });
  it("refreshes pristine instructions after an external update", async () => {
    const initial = bot();
    await act(async () => {
      root.render(instructions(initial));
    });
    await act(async () => {
      root.render(instructions({ ...initial, instructions: "Approved replacement" }));
    });
    expect(descriptionField().value).toBe("Approved replacement");
  });
});

it("cancels an inline name edit", async () => {
  await render();
  await act(async () =>
    container.querySelector<HTMLButtonElement>('[aria-label="Edit name"]')!.click(),
  );
  const input = container.querySelector<HTMLInputElement>('[aria-label="Name"]')!;
  expect(input.value).toBe("Ada");
  await act(async () =>
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
  );
  expect(container.querySelector('[aria-label="Name"]')).toBeNull();
  expect(onSave).not.toHaveBeenCalled();
});

it("focuses the model control for a model deep link", async () => {
  await render("", {}, 1);
  expect(settingsButton().getAttribute("aria-expanded")).toBe("true");
  expect(document.activeElement?.id.endsWith("-model")).toBe(true);
});

it("saves inline name edits on blur and on Enter", async () => {
  await render();
  for (const [value, event] of [
    ["Atlas", new FocusEvent("focusout", { bubbles: true })],
    ["Ada", new KeyboardEvent("keydown", { key: "Enter", bubbles: true })],
  ] as const) {
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Edit name"]')!.click(),
    );
    const input = container.querySelector<HTMLInputElement>('[aria-label="Name"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => input.dispatchEvent(event));
    expect(onSave.mock.lastCall?.[0]).toHaveProperty("name", value);
  }
});

it.each([{ isComposing: true }, { keyCode: 229 }])(
  "keeps an inline name edit open on IME Enter and Escape (%o)",
  async (composition) => {
    await render();
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Edit name"]')!.click(),
    );
    const input = container.querySelector<HTMLInputElement>('[aria-label="Name"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        input,
        "Atlas",
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const windowKeys: string[] = [];
    const onWindowKey = (event: KeyboardEvent) => windowKeys.push(event.key);
    window.addEventListener("keydown", onWindowKey);
    for (const key of ["Enter", "Escape"]) {
      await act(async () =>
        input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, ...composition })),
      );
    }
    window.removeEventListener("keydown", onWindowKey);
    expect(container.querySelector('[aria-label="Name"]')).toBe(input);
    // A composing Escape must not reach page-level Escape listeners such as the reply chip.
    expect(windowKeys).not.toContain("Escape");
    expect(onSave).not.toHaveBeenCalled();
    await act(async () =>
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
    );
    expect(onSave.mock.lastCall?.[0]).toHaveProperty("name", "Atlas");
  },
);

it.each(["color", "notifyOnFinish"])(
  "restores the last accepted %s after an automatic save fails",
  async (field) => {
    await render();
    const control = () =>
      container.querySelector<HTMLButtonElement>(
        field === "color" ? '[aria-label="Avatar color"]' : 'button[id$="-notify-finish"]',
      )!;
    const value = () => control().getAttribute(field === "color" ? "data-color" : "aria-checked");
    await act(async () => control().click());
    expect(value()).toBe(field === "color" ? "blue" : "false");
    onSave.mockRejectedValueOnce(new Error("offline"));
    await act(async () => control().click());
    expect(value()).toBe(field === "color" ? "blue" : "false");
    expect(container.textContent).toContain("offline");
    expect(
      [...container.querySelectorAll("button")].some((node) => node.textContent === "Save"),
    ).toBe(false);
  },
);

it("saves a color change back to the initial value after a successful automatic save", async () => {
  await render();
  const control = () => container.querySelector<HTMLButtonElement>('[aria-label="Avatar color"]')!;
  await act(async () => control().click());
  await act(async () => control().click());
  expect(onSave.mock.lastCall?.[0]).toHaveProperty("color", "ink");
});

describe("BotSettings avatar set persistence", () => {
  it("interprets a legacy missing set as Original without saving a replacement", async () => {
    await render();
    expect(
      container.querySelector('[aria-label="Avatar set"]')?.getAttribute("data-avatar-set"),
    ).toBe("organic");
    expect(onSave).not.toHaveBeenCalled();
  });

  it("saves an explicit set switch atomically with its generated colour and retains it after reload", async () => {
    await render("Billing", { color: "#10B981" });
    const control = () => container.querySelector<HTMLButtonElement>('[aria-label="Avatar set"]')!;
    await act(async () => control().click());
    expect(onSave.mock.lastCall?.[0]).toMatchObject({ avatarSet: "rakazo", color: "#F97316" });
    expect(control().getAttribute("data-avatar-set")).toBe("rakazo");
    await act(async () => root.unmount());
    root = createRoot(container);
    await render("Billing", { color: "#F97316", avatarSet: "rakazo" });
    expect(control().getAttribute("data-avatar-set")).toBe("rakazo");
  });

  it("restores the accepted colour and set when switching fails", async () => {
    await render("Billing", { color: "#10B981" });
    onSave.mockRejectedValueOnce(new Error("offline"));
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Avatar set"]')!.click(),
    );
    const control = container.querySelector('[aria-label="Avatar set"]')!;
    expect(control.getAttribute("data-avatar-set")).toBe("organic");
    expect(control.getAttribute("data-color")).toBe("#10B981");
    expect(container.textContent).toContain("offline");
  });

  it("keeps a colour edit in its existing set", async () => {
    await render("Billing", { avatarSet: "rakazo" });
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Avatar color"]')!.click(),
    );
    expect(onSave.mock.lastCall?.[0]).not.toHaveProperty("avatarSet");
    expect(
      container.querySelector('[aria-label="Avatar set"]')?.getAttribute("data-avatar-set"),
    ).toBe("rakazo");
  });
});

describe("BotSettings cached data", () => {
  const ownComputer = () =>
    container.querySelector<HTMLButtonElement>('button[id$="-own-computer"]')!;
  /** A bot whose newest message is newer than its last settings write. */
  const chatted = {
    updatedAt: "2026-09-05T00:00:00.000Z",
    settingsUpdatedAt: "2026-09-01T00:00:00.000Z",
  };
  /** Types an inline name and commits it with Enter, queuing its save. */
  const renameInline = async (value: string) => {
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Edit name"]')!.click(),
    );
    const input = container.querySelector<HTMLInputElement>('[aria-label="Name"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () =>
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
    );
  };
  const shownName = () =>
    container.querySelector<HTMLButtonElement>('[aria-label="Edit name"]')?.textContent;

  it("shows cached voices at once and refreshes them in the background", async () => {
    queryClient.setQueryData(spaceQueries(null, null).voice.voices.queryKey({ input: {} }), [
      { id: "cached-voice", label: "Cached voice" },
    ]);
    const voicesLoad = deferred<never>();
    vi.mocked(rpc.voice.voices).mockClear().mockReturnValueOnce(voicesLoad.promise);
    await render("Billing", { autoSpeak: true });
    const voices = await openOptions(
      container.querySelector<HTMLElement>('[role="combobox"][id$="-voice"]')!,
    );
    expect(voices.map((option) => option.textContent)).toContain("Cached voice");
    expect(rpc.voice.voices).toHaveBeenCalledTimes(1);
  });

  it("follows a newer bot in fields not edited and keeps the ones that were", async () => {
    await render("Billing", { computerMode: "team" });
    await setDescription("Invoices");
    await render("Remote edit", {
      name: "Grace",
      computerMode: "dedicated",
      updatedAt: "2026-09-02T00:00:00.000Z",
    });
    expect(container.querySelector('[aria-label="Edit name"]')?.textContent).toBe("Grace");
    expect(descriptionField().value).toBe("Invoices");
    await saveProfile();
    const patch = onSave.mock.lastCall?.[0];
    // Only the edited description travels; the adopted computer and name stay off the wire.
    expect(patch).toMatchObject({ description: "Invoices" });
    expect(patch).not.toHaveProperty("name");
    expect(patch).not.toHaveProperty("computerMode");
  });

  it("follows a copy over a description edited back to its stored text", async () => {
    await render("Billing", { ...chatted });
    await setDescription("Draft elsewhere");
    await setDescription("Billing");
    await act(async () => {
      descriptionField().dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    });
    // Restoring the stored text saves nothing.
    expect(onSave).not.toHaveBeenCalled();
    // A copy saved elsewhere moves the description: the panel follows it
    // instead of holding the restored draft, and the next save carries the
    // toggle alone instead of writing the stale text over the copy.
    await render("Remote desc", {
      ...chatted,
      settingsUpdatedAt: "2026-09-06T00:00:00.000Z",
    });
    expect(descriptionField().value).toBe("Remote desc");
    await saveProfile();
    expect(onSave.mock.lastCall?.[0]).toEqual({ notifyOnFinish: false });
  });

  it("takes the first copy that versions settings over one an older build cached", async () => {
    await render("Billing", { updatedAt: chatted.updatedAt, computerMode: "team" });
    await render("Billing", { ...chatted, computerMode: "dedicated" });
    expect(ownComputer().getAttribute("aria-checked")).toBe("true");
  });

  it("follows settings saved elsewhere while the chat's time stands still", async () => {
    await render("Billing", chatted);
    // Another window saved the computer, speech, a voice and a model. No message came, so the
    // roster time did not move.
    await render("Billing", {
      ...chatted,
      settingsUpdatedAt: "2026-09-06T00:00:00.000Z",
      computerMode: "dedicated",
      autoSpeak: true,
      voiceId: "voice-2",
      modelProvider: "openai-compatible",
      modelId: "beta",
    });
    expect(ownComputer().getAttribute("aria-checked")).toBe("true");
    expect(
      container
        .querySelector<HTMLButtonElement>('button[id$="-auto-speak"]')
        ?.getAttribute("aria-checked"),
    ).toBe("true");
    await saveProfile();
    const patch = onSave.mock.lastCall?.[0];
    expect(patch).toMatchObject({ notifyOnFinish: false });
    // The values adopted from the other window stay off the wire.
    expect(patch).not.toHaveProperty("computerMode");
    expect(patch).not.toHaveProperty("autoSpeak");
    expect(patch).not.toHaveProperty("voiceId");
    expect(patch).not.toHaveProperty("modelProvider");
    expect(patch).not.toHaveProperty("modelId");
    expect(patch).not.toHaveProperty("thinkingLevel");
  });

  it("ignores a roster copy read before a local save", async () => {
    const notify = () =>
      container.querySelector<HTMLButtonElement>('button[id$="-notify-finish"]')!;
    await render("Billing", { ...chatted, notifyOnFinish: true });
    await saveProfile();
    // The save's answer, then a roster read that started before the save committed.
    await render("Billing", {
      ...chatted,
      settingsUpdatedAt: "2026-09-06T00:00:00.000Z",
      notifyOnFinish: false,
    });
    await render("Billing", { ...chatted, notifyOnFinish: true });
    expect(notify().getAttribute("aria-checked")).toBe("false");
    await saveProfile();
    expect(onSave.mock.lastCall?.[0]).toMatchObject({ notifyOnFinish: true });
  });

  it("keeps a versioned bot when an older server answers without the settings version", async () => {
    await render("Billing", {
      ...chatted,
      settingsUpdatedAt: "2026-09-06T00:00:00.000Z",
      computerMode: "dedicated",
      voiceId: "voice-2",
    });
    // A delayed roster read from the old server: newer chat time, older settings.
    await render("Billing", {
      updatedAt: "2026-09-07T00:00:00.000Z",
      computerMode: "team",
      voiceId: "voice-1",
    });
    expect(ownComputer().getAttribute("aria-checked")).toBe("true");
    await saveProfile();
    const patch = onSave.mock.lastCall?.[0];
    expect(patch).toMatchObject({ notifyOnFinish: false });
    expect(patch).not.toHaveProperty("computerMode");
    expect(patch).not.toHaveProperty("voiceId");
  });

  it("lets a newer copy win a field an in-flight save never sent", async () => {
    const gate = deferred<undefined>();
    onSave.mockImplementationOnce(() => gate.promise);
    await render("Billing", { ...chatted, voiceId: "voice-1" });
    await saveProfile();
    // While the save runs, another window saves a different voice.
    await render("Billing", {
      ...chatted,
      settingsUpdatedAt: "2026-09-06T00:00:00.000Z",
      voiceId: "voice-2",
      notifyOnFinish: false,
    });
    await act(async () => gate.resolve(undefined));
    await act(flush);
    // The finished save must not pull the baseline back to voice-1, so voice-3 still applies.
    await render("Billing", {
      ...chatted,
      settingsUpdatedAt: "2026-09-07T00:00:00.000Z",
      voiceId: "voice-3",
      notifyOnFinish: false,
    });
    await saveProfile();
    const patch = onSave.mock.lastCall?.[0];
    expect(patch).toMatchObject({ notifyOnFinish: true });
    expect(patch).not.toHaveProperty("voiceId");
  });

  it("saves a toggle back off when the in-flight save makes the draft match its baseline", async () => {
    const gate = deferred<undefined>();
    onSave.mockImplementationOnce(() => gate.promise);
    await render("Billing", { voiceId: "voice-1" });
    const readAloud = () =>
      container.querySelector<HTMLButtonElement>('button[id$="-auto-speak"]')!;
    await act(async () => readAloud().click());
    expect(onSave.mock.lastCall?.[0]).toMatchObject({ autoSpeak: true });
    // Off again while the first save still runs: the draft holds the value the
    // server started with, but the second edit is not settled yet.
    await act(async () => readAloud().click());
    // The server copy that lands holds read-aloud on.
    await render("Billing", {
      voiceId: "voice-1",
      settingsUpdatedAt: "2026-09-06T00:00:00.000Z",
      autoSpeak: true,
    });
    await act(async () => gate.resolve(undefined));
    await act(flush);
    // The second save still runs, so the panel and the server both end on off.
    expect(readAloud().getAttribute("aria-checked")).toBe("false");
    const toggles = onSave.mock.calls.filter(([patch]) => patch.autoSpeak !== undefined);
    expect(toggles.map(([patch]) => patch.autoSpeak)).toEqual([true, false]);
  });

  it("does not queue the toggle again when a copy adopts another advanced field mid-save", async () => {
    const gate = deferred<undefined>();
    onSave.mockImplementationOnce(() => gate.promise);
    await render("Billing", { voiceId: "voice-1" });
    await act(async () =>
      container.querySelector<HTMLButtonElement>('button[id$="-auto-speak"]')!.click(),
    );
    expect(onSave.mock.calls[0]?.[0]).toMatchObject({ autoSpeak: true });
    // A half-typed description still waiting for its blur.
    await setDescription("half typed");
    // The copy that lands carries the saved toggle and another advanced
    // setting. Adopting it re-renders the autosave effect while the first save
    // is still unsettled; the toggle edit must not queue a second time.
    await render("Billing", {
      voiceId: "voice-2",
      settingsUpdatedAt: "2026-09-06T00:00:00.000Z",
      autoSpeak: true,
    });
    await act(async () => gate.resolve(undefined));
    await act(flush);
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave.mock.calls[0]?.[0]).not.toHaveProperty("description");
    expect(descriptionField().value).toBe("half typed");
  });

  it("pulls a voice an in-flight save sent forward to a copy that beat it", async () => {
    vi.mocked(rpc.voice.voices).mockResolvedValue([
      { id: "voice-1", label: "Voice one" },
      { id: "voice-2", label: "Voice two" },
      { id: "voice-3", label: "Voice three" },
    ]);
    const gate = deferred<undefined>();
    onSave.mockImplementationOnce(() => gate.promise);
    await render("Billing", { ...chatted, autoSpeak: true, voiceId: "voice-1" });
    const voiceField = () =>
      container.querySelector<HTMLElement>('[role="combobox"][id$="-voice"]')!;
    const option = (await openOptions(voiceField())).find(
      (entry) => entry.textContent === "Voice two",
    );
    await act(async () => option?.click());
    expect(onSave.mock.lastCall?.[0]).toMatchObject({ voiceId: "voice-2" });
    // While that save runs, another window saves a different voice.
    await render("Billing", {
      ...chatted,
      settingsUpdatedAt: "2026-09-06T00:00:00.000Z",
      autoSpeak: true,
      voiceId: "voice-3",
    });
    await act(async () => gate.resolve(undefined));
    await act(flush);
    // The settled save must not leave the picker on the beaten voice.
    expect(voiceField().textContent).toContain("Voice three");
    await saveProfile();
    const patch = onSave.mock.lastCall?.[0];
    expect(patch).toMatchObject({ notifyOnFinish: false });
    expect(patch).not.toHaveProperty("voiceId");
  });

  it("keeps a voice picked after submitting over the copy that beat the save", async () => {
    vi.mocked(rpc.voice.voices).mockResolvedValue([
      { id: "voice-1", label: "Voice one" },
      { id: "voice-2", label: "Voice two" },
      { id: "voice-3", label: "Voice three" },
      { id: "voice-4", label: "Voice four" },
    ]);
    const gate = deferred<undefined>();
    onSave.mockImplementationOnce(() => gate.promise);
    await render("Billing", { ...chatted, autoSpeak: true, voiceId: "voice-1" });
    const voiceField = () =>
      container.querySelector<HTMLElement>('[role="combobox"][id$="-voice"]')!;
    const pick = async (label: string) => {
      const option = (await openOptions(voiceField())).find((entry) => entry.textContent === label);
      await act(async () => option?.click());
    };
    await pick("Voice two");
    expect(onSave.mock.lastCall?.[0]).toMatchObject({ voiceId: "voice-2" });
    await render("Billing", {
      ...chatted,
      settingsUpdatedAt: "2026-09-06T00:00:00.000Z",
      autoSpeak: true,
      voiceId: "voice-3",
    });
    // The user picks again while the first save still runs.
    await pick("Voice four");
    await act(async () => gate.resolve(undefined));
    await act(flush);
    // The later pick is what travels, not the voice the beaten save sent.
    expect(onSave).toHaveBeenLastCalledWith(expect.objectContaining({ voiceId: "voice-4" }));
  });

  it("does not roll the colour baseline behind a copy that beat an in-flight save", async () => {
    const gate = deferred<undefined>();
    onSave.mockImplementationOnce(() => gate.promise);
    await render("Billing", { ...chatted });
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Avatar color"]')!.click(),
    );
    expect(onSave.mock.lastCall?.[0]).toMatchObject({ color: "blue" });
    // The save's own reply lands, then another window's colour, both while it runs.
    await render("Billing", {
      ...chatted,
      settingsUpdatedAt: "2026-09-06T00:00:00.000Z",
      color: "blue",
    });
    await render("Billing", {
      ...chatted,
      settingsUpdatedAt: "2026-09-07T00:00:00.000Z",
      color: "#0EA5E9",
    });
    await act(async () => gate.resolve(undefined));
    await act(flush);
    await saveProfile();
    const patch = onSave.mock.lastCall?.[0];
    expect(patch).toMatchObject({ notifyOnFinish: false });
    // The settled save must not put its beaten colour back as the baseline.
    expect(patch).not.toHaveProperty("color");
  });

  it("keeps superseded profile fields off a save queued behind a beaten one", async () => {
    vi.mocked(rpc.voice.voices).mockResolvedValue([
      { id: "voice-1", label: "Voice one" },
      { id: "voice-2", label: "Voice two" },
      { id: "voice-3", label: "Voice three" },
    ]);
    const gate = deferred<undefined>();
    onSave.mockImplementationOnce(() => gate.promise);
    await render("Billing", { ...chatted, autoSpeak: true, voiceId: "voice-1" });
    const voiceField = () =>
      container.querySelector<HTMLElement>('[role="combobox"][id$="-voice"]')!;
    const option = (await openOptions(voiceField())).find(
      (entry) => entry.textContent === "Voice two",
    );
    await act(async () => option?.click());
    expect(onSave.mock.lastCall?.[0]).toMatchObject({ voiceId: "voice-2" });
    // Another window saves a different voice, colour and description while the
    // first save runs, and the notify toggle queues behind it.
    await render("Billing", {
      ...chatted,
      settingsUpdatedAt: "2026-09-06T00:00:00.000Z",
      autoSpeak: true,
      voiceId: "voice-3",
      color: "#0EA5E9",
      description: "Remote",
      notifyOnFinish: false,
    });
    await saveProfile();
    await act(async () => gate.resolve(undefined));
    await act(flush);
    // The queued toggle saves alone: the fields the beaten save sent were
    // settled onto the newer copy, not held back by the stale panel values.
    expect(onSave).toHaveBeenLastCalledWith({ notifyOnFinish: true });
    expect(voiceField().textContent).toContain("Voice three");
  });

  it("sends a toggle queued behind a held save with its own value, not the draft's", async () => {
    const gate = deferred<undefined>();
    onSave.mockImplementationOnce(() => gate.promise);
    const notify = () =>
      container.querySelector<HTMLButtonElement>('button[id$="-notify-finish"]')!;
    await render();
    // A computer save holds the queue while the user toggles notifications
    // off and immediately back on.
    await act(async () => ownComputer().click());
    await saveProfile();
    await saveProfile();
    await act(async () => gate.resolve(undefined));
    await act(flush);
    // The off-save settles with the value it sent, not with the draft the
    // second toggle already moved on, so the queued on-save still has
    // something to change and notifications reach the server turned on.
    const toggles = onSave.mock.calls.filter(([patch]) => patch.notifyOnFinish !== undefined);
    expect(toggles.map(([patch]) => patch.notifyOnFinish)).toEqual([false, true]);
    expect(notify().getAttribute("aria-checked")).toBe("true");
  });

  it("keeps a queued on toggle pending when a copy restates the off the no-op save met", async () => {
    const holdComputer = deferred<undefined>();
    const holdToggle = deferred<undefined>();
    onSave
      .mockImplementationOnce(() => holdComputer.promise)
      .mockImplementationOnce(() => holdToggle.promise);
    const notify = () =>
      container.querySelector<HTMLButtonElement>('button[id$="-notify-finish"]')!;
    await render("Billing", { ...chatted });
    // A computer save holds the queue while the user toggles notifications off
    // and immediately back on.
    await act(async () => ownComputer().click());
    await saveProfile();
    await saveProfile();
    // Another window turns notifications off while both toggles wait, so the
    // queued off-save meets it as a no-op, and a second copy restates the off
    // before the on-save runs.
    await render("Billing", {
      ...chatted,
      settingsUpdatedAt: "2026-09-06T00:00:00.000Z",
      notifyOnFinish: false,
    });
    await act(async () => holdComputer.resolve(undefined));
    await act(flush);
    await render("Billing", {
      ...chatted,
      settingsUpdatedAt: "2026-09-07T00:00:00.000Z",
      notifyOnFinish: false,
    });
    // The off-save confirmed only the edit it was queued with, so the newer on
    // edit stays pending and the second copy cannot flip the switch back off.
    expect(notify().getAttribute("aria-checked")).toBe("true");
    await act(async () => holdToggle.resolve(undefined));
    await act(flush);
    expect(onSave).toHaveBeenLastCalledWith({ notifyOnFinish: true });
  });

  it("keeps a queued rename pending when a copy restates the name a no-op save met", async () => {
    const holdComputer = deferred<undefined>();
    const holdRename = deferred<undefined>();
    onSave
      .mockImplementationOnce(() => holdComputer.promise)
      .mockImplementationOnce(() => holdRename.promise);
    await render("Billing", { ...chatted });
    // A computer save holds the queue while the user renames the bot twice.
    await act(async () => ownComputer().click());
    await renameInline("Atlas");
    await renameInline("Grace");
    // Another window stores the first name while both renames wait, so the
    // queued Atlas save meets it as a no-op.
    await render("Billing", {
      ...chatted,
      settingsUpdatedAt: "2026-09-06T00:00:00.000Z",
      name: "Atlas",
    });
    await act(async () => holdComputer.resolve(undefined));
    await act(flush);
    // The beaten Atlas save must not put its own name back on screen.
    expect(shownName()).toBe("Grace");
    // A second copy restates that name while the Grace save is still queued.
    await render("Billing", {
      ...chatted,
      settingsUpdatedAt: "2026-09-07T00:00:00.000Z",
      name: "Atlas",
    });
    // The Atlas save confirmed only the edit it was queued with, so the newer
    // Grace edit stays pending and the copy cannot flip the name back.
    expect(shownName()).toBe("Grace");
    await act(async () => holdRename.resolve(undefined));
    await act(flush);
    // Grace still travels, and the copy that beat the save then owns the name,
    // as with any beaten save.
    expect(onSave).toHaveBeenLastCalledWith(expect.objectContaining({ name: "Grace" }));
    expect(shownName()).toBe("Atlas");
  });

  it("puts a refused rename back and lets later copies follow the name", async () => {
    await render("Billing", { ...chatted });
    onSave.mockRejectedValueOnce(new Error("offline"));
    await renameInline("Atlas");
    // The refused name does not stay on screen: the server still holds Ada.
    expect(shownName()).toBe("Ada");
    // The rolled-back name counts as confirmed again, so a copy saved
    // elsewhere is adopted instead of blocked by the failed edit.
    await render("Billing", {
      ...chatted,
      settingsUpdatedAt: "2026-09-06T00:00:00.000Z",
      name: "Grace",
    });
    expect(shownName()).toBe("Grace");
    await saveProfile();
    // The refused rename is not resent behind an unrelated save.
    expect(onSave.mock.lastCall?.[0]).toEqual({ notifyOnFinish: false });
  });

  it("keeps a rename queued behind a refused one instead of rolling it back", async () => {
    const gate = deferred<undefined>();
    onSave.mockImplementationOnce(() => gate.promise);
    await render("Billing", { ...chatted });
    await renameInline("Atlas");
    await renameInline("Grace");
    await act(async () => gate.reject(new Error("offline")));
    await act(flush);
    // The refused Atlas save must not put its own name over the queued Grace edit.
    expect(shownName()).toBe("Grace");
    expect(onSave).toHaveBeenLastCalledWith(expect.objectContaining({ name: "Grace" }));
  });

  it("keeps a beaten model save from pulling an outside thinking level onto the next pick", async () => {
    vi.mocked(rpc.models.credentials).mockResolvedValueOnce([
      {
        id: "cred-compatible",
        provider: "openai-compatible",
        label: "Local server",
        hasKey: true,
        isDefault: true,
        modelId: "alpha",
        enabledModelIds: ["alpha", "beta", "gamma"],
        apiProtocol: "anthropic-messages",
        modelSettings: { beta: { reasoning: true } },
      },
    ]);
    vi.mocked(rpc.models.list).mockResolvedValueOnce([
      {
        provider: "openai-compatible",
        providerName: "Local server",
        id: "alpha",
        label: "Alpha",
        billing: "",
      },
      {
        provider: "openai-compatible",
        providerName: "Local server",
        id: "beta",
        label: "Beta",
        billing: "",
      },
      {
        provider: "openai-compatible",
        providerName: "Local server",
        id: "gamma",
        label: "Gamma",
        billing: "",
      },
    ]);
    const gate = deferred<undefined>();
    onSave.mockImplementationOnce(() => gate.promise);
    await render("Billing", { ...chatted, modelProvider: "openai-compatible", modelId: "beta" });
    const pick = async (id: string) => {
      const option = (await openModelPicker()).find(
        (row) => row.dataset.value === `openai-compatible::${id}`,
      );
      await act(async () => option?.click());
    };
    await pick("alpha");
    expect(onSave.mock.lastCall?.[0]).toMatchObject({ modelId: "alpha", thinkingLevel: null });
    // Another window stores the beta model with a thinking level while the
    // first save runs, and the user picks again before it settles.
    await render("Billing", {
      ...chatted,
      settingsUpdatedAt: "2026-09-06T00:00:00.000Z",
      modelProvider: "openai-compatible",
      modelId: "beta",
      thinkingLevel: "high",
    });
    await pick("gamma");
    await act(async () => gate.resolve(undefined));
    await act(flush);
    // Gamma travels with the level reset, never with Beta's stored level, and
    // only once: the settled saves must converge instead of re-sending the
    // pick until the panel's values agree again.
    const modelSaves = onSave.mock.calls.filter(([patch]) => patch.modelProvider !== undefined);
    expect(modelSaves).toHaveLength(2);
    expect(modelSaves.at(-1)?.[0]).toMatchObject({ modelId: "gamma", thinkingLevel: null });
    expect(onSave.mock.calls.some(([patch]) => patch.thinkingLevel === "high")).toBe(false);
    await saveProfile();
    // The next save carries the toggle alone.
    expect(onSave.mock.lastCall?.[0]).toEqual({ notifyOnFinish: false });
  });

  it("sends a pick queued behind a save that settled with no newer copy", async () => {
    vi.mocked(rpc.models.credentials).mockResolvedValueOnce([
      {
        id: "cred-compatible",
        provider: "openai-compatible",
        label: "Local server",
        hasKey: true,
        isDefault: true,
        modelId: "alpha",
        enabledModelIds: ["alpha", "beta", "gamma"],
        apiProtocol: "anthropic-messages",
        modelSettings: { beta: { reasoning: true } },
      },
    ]);
    vi.mocked(rpc.models.list).mockResolvedValueOnce([
      {
        provider: "openai-compatible",
        providerName: "Local server",
        id: "alpha",
        label: "Alpha",
        billing: "",
      },
      {
        provider: "openai-compatible",
        providerName: "Local server",
        id: "beta",
        label: "Beta",
        billing: "",
      },
      {
        provider: "openai-compatible",
        providerName: "Local server",
        id: "gamma",
        label: "Gamma",
        billing: "",
      },
    ]);
    const gate = deferred<undefined>();
    onSave.mockImplementationOnce(() => gate.promise);
    await render("Billing", { ...chatted, modelProvider: "openai-compatible", modelId: "beta" });
    const pick = async (id: string) => {
      const option = (await openModelPicker()).find(
        (row) => row.dataset.value === `openai-compatible::${id}`,
      );
      await act(async () => option?.click());
    };
    await pick("alpha");
    expect(onSave.mock.lastCall?.[0]).toMatchObject({ modelId: "alpha", thinkingLevel: null });
    // Gamma is picked while Alpha's save runs, and no newer copy arrives before it settles.
    await pick("gamma");
    await act(async () => gate.resolve(undefined));
    await act(flush);
    // The settled save must not take Gamma's pick as its own baseline, or the
    // queued save would find nothing changed and never send the pick.
    const modelSaves = onSave.mock.calls.filter(([patch]) => patch.modelProvider !== undefined);
    expect(modelSaves).toHaveLength(2);
    expect(modelSaves.at(-1)?.[0]).toMatchObject({ modelId: "gamma", thinkingLevel: null });
    await saveProfile();
    // The next save carries the toggle alone.
    expect(onSave.mock.lastCall?.[0]).toEqual({ notifyOnFinish: false });
  });

  it("keeps a level reset picked before a newer copy over that copy's stored level", async () => {
    vi.mocked(rpc.models.credentials).mockResolvedValueOnce([
      {
        id: "cred-compatible",
        provider: "openai-compatible",
        label: "Local server",
        hasKey: true,
        isDefault: true,
        modelId: "alpha",
        enabledModelIds: ["alpha", "beta", "gamma"],
        apiProtocol: "anthropic-messages",
        modelSettings: { beta: { reasoning: true }, gamma: { reasoning: true } },
      },
    ]);
    vi.mocked(rpc.models.list).mockResolvedValueOnce([
      {
        provider: "openai-compatible",
        providerName: "Local server",
        id: "alpha",
        label: "Alpha",
        billing: "",
      },
      {
        provider: "openai-compatible",
        providerName: "Local server",
        id: "beta",
        label: "Beta",
        billing: "",
      },
      {
        provider: "openai-compatible",
        providerName: "Local server",
        id: "gamma",
        label: "Gamma",
        billing: "",
      },
    ]);
    const gate = deferred<undefined>();
    onSave.mockImplementationOnce(() => gate.promise);
    await render("Billing", { ...chatted, modelProvider: "openai-compatible", modelId: "beta" });
    const pick = async (id: string) => {
      const option = (await openModelPicker()).find(
        (row) => row.dataset.value === `openai-compatible::${id}`,
      );
      await act(async () => option?.click());
    };
    await pick("alpha");
    // Gamma is picked, resetting the level, while Alpha's save still runs.
    await pick("gamma");
    // A copy saved elsewhere arrives after the pick and before the save settles.
    await render("Billing", {
      ...chatted,
      settingsUpdatedAt: "2026-09-06T00:00:00.000Z",
      modelProvider: "openai-compatible",
      modelId: "beta",
      thinkingLevel: "high",
    });
    await act(async () => gate.resolve(undefined));
    await act(flush);
    // Gamma travels with the reset, never with the copy's stored level.
    const modelSaves = onSave.mock.calls.filter(([patch]) => patch.modelProvider !== undefined);
    expect(modelSaves).toHaveLength(2);
    expect(modelSaves.at(-1)?.[0]).toMatchObject({ modelId: "gamma", thinkingLevel: null });
    expect(onSave.mock.calls.some(([patch]) => patch.thinkingLevel === "high")).toBe(false);
  });

  it("keeps a re-picked model from holding the panel off a newer copy", async () => {
    vi.mocked(rpc.models.credentials).mockResolvedValueOnce([
      {
        id: "cred-compatible",
        provider: "openai-compatible",
        label: "Local server",
        hasKey: true,
        isDefault: true,
        modelId: "alpha",
        enabledModelIds: ["alpha", "beta"],
        apiProtocol: "anthropic-messages",
        modelSettings: { beta: { reasoning: true } },
      },
    ]);
    await render("Billing", { ...chatted, modelProvider: "openai-compatible", modelId: "beta" });
    await act(() => flush());
    // Re-picking the model the panel already shows must not count as an edit.
    const shown = (await openModelPicker()).find((option) => option.dataset.checked === "true");
    expect(shown?.dataset.value).toBe("openai-compatible::beta");
    await act(async () => shown!.click());
    // A copy saved elsewhere switches the model, and the panel follows it.
    await render("Billing", {
      ...chatted,
      settingsUpdatedAt: "2026-09-06T00:00:00.000Z",
      modelProvider: "openai-compatible",
      modelId: "alpha",
    });
    const adopted = (await openModelPicker()).find((option) => option.dataset.checked === "true");
    expect(adopted?.dataset.value).toBe("openai-compatible::alpha");
    await saveProfile();
    // The adopted model stays off the wire.
    expect(onSave.mock.lastCall?.[0]).toEqual({ notifyOnFinish: false });
  });
});
