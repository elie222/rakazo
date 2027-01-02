// @vitest-environment ctrl-dom

import { i18n } from "@lingui/core";
import { deferred, flush } from "@rakazo/core/test-async";
import type * as UiWeb from "@rakazo/ui-web";
import { toast } from "@rakazo/ui-web";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

type UiWebModule = typeof UiWeb;

/** Provider rows end with their "Connect" action; models show their name alone. */
const optionName = (entry: Element) => entry.textContent?.replace(/Connect$/, "");
const models = vi.hoisted(() => ({
  list: vi.fn(),
  role: vi.fn(),
  forRole: vi.fn(),
  setRole: vi.fn(),
  media: vi.fn(),
  setMedia: vi.fn(),
  credentials: vi.fn(),
  organizationConnections: {
    available: vi.fn(async () => ({ connections: [], canManage: false, selectedId: null })),
  },
  connect: vi.fn(),
  disconnect: vi.fn(),
  disconnectPreview: vi.fn(),
  rename: vi.fn(),
  saveModelSettings: vi.fn(),
  saveConnectionTimeout: vi.fn(),
  setDefault: vi.fn(),
  probeOpenAiCompatible: vi.fn(),
  probeCli: vi.fn(),
  beginOAuth: vi.fn(),
  cancelOAuth: vi.fn(),
  completeOAuth: vi.fn(),
  finishOAuth: vi.fn(),
  submitOAuthCode: vi.fn(),
}));

const autoReview = vi.hoisted(() => ({ get: vi.fn() }));
const preferences = vi.hoisted(() => ({ update: vi.fn() }));

vi.mock("../../lib/query/rpc", () => {
  const rpc = {
    analytics: { starterCreditRecovery: vi.fn(async () => ({ attempt: null })) },
    models,
    autoReview,
    preferences,
    usage: { limits: vi.fn(async () => []) },
    bots: { list: vi.fn(async () => []), update: vi.fn() },
    me: vi.fn(),
    spaceSettings: { overrides: vi.fn(async () => []) },
  };
  return {
    selectedSpaceId: () => "space-1",
    rpc,
    rpcForSpace: () => rpc,
    createSpaceRpc: () => rpc,
  };
});
vi.mock("../../lib/models/localized-provider-hint", () => ({
  localizedProviderHint: () => "API key",
  providerRowHint: () => null,
}));
vi.mock("@rakazo/ui-web", async (importOriginal) => {
  const actual = await importOriginal<UiWebModule>();
  const Pass = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    ...actual,
    toast: Object.assign(actual.toast, { error: vi.fn() }),
    AlertDialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
      open ? <div>{children}</div> : null,
    AlertDialogAction: ({
      children,
      onClick,
      disabled,
    }: {
      children?: ReactNode;
      onClick?: () => void;
      disabled?: boolean;
    }) => (
      <button type="button" disabled={disabled} onClick={onClick}>
        {children}
      </button>
    ),
    AlertDialogCancel: ({ children, onClick }: { children?: ReactNode; onClick?: () => void }) => (
      <button type="button" onClick={onClick}>
        {children}
      </button>
    ),
    AlertDialogContent: Pass,
    AlertDialogDescription: Pass,
    AlertDialogFooter: Pass,
    AlertDialogHeader: Pass,
    AlertDialogTitle: Pass,
    Button: ({
      children,
      onClick,
      disabled,
      variant: _variant,
      size: _size,
      ...props
    }: ComponentProps<"button"> & { variant?: string; size?: string }) => (
      <button type="button" disabled={disabled} onClick={onClick} {...props}>
        {children}
      </button>
    ),
    // Dialogs render inline, and only while open.
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
      open ? <div>{children}</div> : null,
    DialogClose: Pass,
    DialogContent: Pass,
    DialogDescription: ({ children }: { children?: ReactNode }) => (
      <p data-testid="model-description">{children}</p>
    ),
    DialogHeader: Pass,
    DialogTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
    Input: (props: ComponentProps<"input">) => <input {...props} />,
  };
});

import { rpc } from "../../lib/query/rpc";
import { ModelSettingsOverlay } from "./ModelSettingsOverlay";

const STORED_PLACEHOLDER = "Paste a replacement key";
const deepseekEntry = {
  provider: "deepseek",
  providerName: "DeepSeek",
  id: "deepseek-chat",
  label: "DeepSeek Chat",
  billing: "API key",
  auth: "api-key" as const,
  authHint: "API key",
};
const openrouterEntry = {
  provider: "openrouter",
  providerName: "OpenRouter",
  id: "fixture/router-model",
  label: "Router model",
  billing: "API key",
  auth: "api-key" as const,
  authHint: "API key",
};
const compatibleEntry = {
  provider: "openai-compatible",
  providerName: "OpenAI-compatible",
  id: "custom",
  label: "Custom model",
  billing: "Your server",
  auth: "api-key" as const,
  authHint: "Custom server",
  placeholder: true,
  endpointPresets: [{ name: "Ollama Cloud", baseUrl: "https://ollama.com/v1" }],
};
const deepseekCredential = {
  id: "cred-deepseek",
  provider: "deepseek",
  label: "DeepSeek",
  hasKey: true,
  isDefault: true,
  modelId: "deepseek-chat",
};

function account(provider: string, modelId: string) {
  return {
    userId: "user-1",
    email: "ada@example.test",
    name: "Ada",
    spaceId: "space-1",
    isDeploymentOwner: false,
    isAdmin: false,
    needsModel: false,
    defaultProvider: provider,
    defaultModel: modelId,
    hostCredentialProvider: null,
    hostCredentialSource: null,
    computerHost: null,
    canChooseHostComputer: false,
    sandboxProvider: "docker",
    mcpStdioEnabled: false,
    avatarStyle: "organic" as const,
    billingEnabled: false,
    labs: [],
    ticketBoardEnabled: false,
    labsAvailable: [],
    navLinks: [],
    phoneCallsEnabled: false,
  };
}

function buttons(container: HTMLElement, text: string) {
  const found = [...container.querySelectorAll("button")].filter((entry) =>
    entry.textContent?.includes(text),
  );
  if (found.length === 0) throw new Error(`Missing button: ${text}`);
  return found;
}

function keyField(container: HTMLElement) {
  const input = container.querySelector("#model-api-key");
  if (!(input instanceof HTMLInputElement)) throw new Error("Missing API key field");
  return input;
}

function compatibleKeyField(container: HTMLElement) {
  const input = [...container.querySelectorAll("input")].find(
    (entry) => entry.getAttribute("aria-label") === "API key",
  );
  if (!(input instanceof HTMLInputElement)) throw new Error("Missing compatible API key field");
  return input;
}

async function typeInto(input: HTMLInputElement, value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function click(element: Element | null | undefined) {
  if (!(element instanceof HTMLElement)) throw new Error("Missing element");
  await act(async () => element.click());
  await act(async () => {
    await Promise.resolve();
  });
}

/** Opens the disconnect question and answers it once its preview has been read. */
async function confirmDisconnect(container: HTMLElement) {
  await click(buttons(container, "Disconnect")[0]);
  const answer = () => buttons(container, "Disconnect").at(-1) as HTMLButtonElement;
  await act(async () => {
    await vi.waitFor(() => expect(answer().disabled).toBe(false));
  });
  await click(answer());
}

function section(role: "main" | "approval" | "computer") {
  const found = document.querySelector(`[data-testid="model-role-${role}"]`);
  if (!found) throw new Error(`Missing ${role} model list`);
  return found;
}

/** Visible names of the open picker's options. */
function pickerOptions() {
  return [...document.querySelectorAll<HTMLElement>('[role="option"]')].map(optionName);
}

async function openPicker(label: string, role: "main" | "computer" = "main") {
  await click(section(role).querySelector(`button[aria-label="${label}"]`));
}

async function choose(option: string) {
  await click(
    [...document.querySelectorAll('[role="option"]')].find((entry) => optionName(entry) === option),
  );
}

/** Picks a model or a not-connected provider from one of the list's pickers. */
async function pick(label: string, option: string, role: "main" | "computer" = "main") {
  await openPicker(label, role);
  await choose(option);
}

/** Picks one item from the options menu of the main model's first row. */
async function rowMenu(item: string) {
  await click(
    section("main").querySelector(
      '[data-testid="model-role-row-1"] button[aria-label$=" options"]',
    ),
  );
  await click(
    [...document.querySelectorAll('[role="menuitem"]')].find((entry) => entry.textContent === item),
  );
}

/** Opens a connection's name field from its Rename button. */
async function renameField(container: HTMLElement) {
  await click(buttons(container, "Rename")[0]);
  const input = container.querySelector<HTMLInputElement>("input[maxlength]");
  if (!input) throw new Error("Missing name field");
  return input;
}

/** Opens the connection dialog for the main model's first row. */
const manage = () => rowMenu("Manage provider");

/** The open connection form's title, or the title of the page that replaced the lists. */
function titles(container: HTMLElement) {
  return [
    ...container.querySelectorAll(
      '[data-testid="model-connection-title"], [data-testid="settings-page-title"]',
    ),
  ].map((entry) => entry.textContent);
}

function testQueryClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}

async function renderSettings(
  embedded = true,
  queryClient = testQueryClient(),
  scope: "account" | "space" = "account",
  initialProvider?: string | null,
  onClearInitialProvider?: () => void,
) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const render = () =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <ModelSettingsOverlay
          embedded={embedded}
          scope={scope}
          initialProvider={initialProvider}
          onClearInitialProvider={onClearInitialProvider}
          onClose={() => undefined}
        />
      </QueryClientProvider>,
    );
  await act(async () => {
    render();
  });
  await act(async () => {
    await Promise.resolve();
  });
  return {
    container,
    async rerender() {
      await act(async () => {
        render();
      });
    },
    async unmount() {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    },
  };
}

beforeEach(() => {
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
  vi.mocked(rpc.me).mockResolvedValue(account("deepseek", "deepseek-chat"));
  models.list.mockResolvedValue([deepseekEntry]);
  models.credentials.mockResolvedValue([]);
  const noMedia = { options: [], selected: null };
  models.media.mockResolvedValue({ image: noMedia, video: noMedia });
  autoReview.get.mockResolvedValue({
    mode: "ask",
    enabled: false,
    skipApprovals: false,
    checkerAvailable: true,
  });
  models.connect.mockResolvedValue({});
  models.disconnect.mockResolvedValue(undefined);
  models.disconnectPreview.mockResolvedValue({
    mainModel: false,
    otherChoice: false,
    usedBy: [],
    usedByTotal: 0,
  });
  models.forRole.mockImplementation(() => models.list());
  models.setRole.mockImplementation(
    async ({ role: _role, expectedUserId: _user, ...patch }: Record<string, unknown>) => ({
      primary: null,
      backups: [],
      ...patch,
    }),
  );
  // The main role's first slot is the space default once its provider is connected.
  models.role.mockImplementation(async ({ role }: { role: string }) => {
    if (role !== "main") return { primary: null, backups: [] };
    const [me, credentials] = await Promise.all([rpc.me(), models.credentials()]);
    const connected =
      !me.needsModel &&
      (credentials as { provider: string }[]).some(
        (entry) => entry.provider === me.defaultProvider,
      );
    return {
      primary: connected ? { provider: me.defaultProvider, modelId: me.defaultModel } : null,
      backups: [],
      ...(connected ? { seesImages: true } : {}),
    };
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  vi.clearAllMocks();
});

it("reopens on cached models without a spinner and refreshes them behind it", async () => {
  models.credentials.mockResolvedValue([deepseekCredential]);
  const queryClient = testQueryClient();
  const first = await renderSettings(true, queryClient);
  expect(first.container.querySelector('[data-testid="model-role-row-1"]')).not.toBeNull();
  await first.unmount();

  const hold = new Promise<never>(() => undefined);
  models.list.mockReturnValue(hold);
  models.role.mockReturnValue(hold);
  models.forRole.mockReturnValue(hold);
  const listCalls = models.list.mock.calls.length;
  const roleCalls = models.role.mock.calls.length;
  const view = await renderSettings(true, queryClient);
  try {
    expect(view.container.querySelector('[aria-label="Loading model catalog…"]')).toBeNull();
    expect(view.container.querySelector('[data-testid="model-role-row-1"]')).not.toBeNull();
    expect(models.list.mock.calls.length).toBeGreaterThan(listCalls);
    expect(models.role.mock.calls.length).toBeGreaterThan(roleCalls);
  } finally {
    await view.unmount();
  }
});

it("shows a stored BYOK key when provider settings reopen", async () => {
  models.credentials.mockResolvedValue([deepseekCredential]);

  const view = await renderSettings();
  try {
    expect(view.container.querySelector("#model-api-key")).toBeNull();
    await manage();
    expect(titles(view.container)).toEqual(["DeepSeek"]);
    const input = keyField(view.container);
    expect(input.value).toBe("");
    expect(input.placeholder).toBe(STORED_PLACEHOLDER);
    expect(input.type).toBe("password");
    expect(view.container.textContent).not.toContain("sk-");
    expect(buttons(view.container, "Replace API key")[0]?.disabled).toBe(true);

    await typeInto(input, "sk-replacement-key");
    expect(keyField(view.container).value).toBe("sk-replacement-key");

    await typeInto(keyField(view.container), "");
    expect(keyField(view.container).value).toBe("");
    expect(keyField(view.container).placeholder).toBe(STORED_PLACEHOLDER);

    await typeInto(keyField(view.container), "sk-replacement-key");
    await click(buttons(view.container, "Replace API key")[0]);
    expect(models.connect).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "deepseek", apiKey: "sk-replacement-key" }),
    );
    // The connection's page stays open and shows the stored key again.
    expect(titles(view.container)).toEqual(["DeepSeek"]);
    expect(keyField(view.container).value).toBe("");
    expect(keyField(view.container).placeholder).toBe(STORED_PLACEHOLDER);

    models.credentials.mockResolvedValue([]);
    await confirmDisconnect(view.container);
    expect(models.disconnect).toHaveBeenCalledWith({
      provider: "deepseek",
      credentialId: "cred-deepseek",
    });
    expect(view.container.querySelector("#model-api-key")).toBeNull();

    await pick("Change Main model", "DeepSeek");
    expect(titles(view.container)).toEqual(["Connect DeepSeek"]);
    expect(keyField(view.container).value).toBe("");
    expect(keyField(view.container).placeholder).toBe("sk-…");
  } finally {
    await view.unmount();
  }
});

/** The field a visible label names, as the shared settings fields label their inputs. */
function labeled(container: HTMLElement, text: string) {
  const label = [...container.querySelectorAll("label")].find(
    (entry) => entry.textContent === text,
  );
  const field = label?.htmlFor ? container.ownerDocument.getElementById(label.htmlFor) : null;
  return (field ?? label?.querySelector('[role="checkbox"]') ?? null) as HTMLInputElement | null;
}

it("lists a model the catalog describes on its connection page and lets its settings open", async () => {
  models.list.mockResolvedValue([{ ...deepseekEntry, contextWindow: 128_000, maxTokens: 8_000 }]);
  models.credentials.mockResolvedValue([deepseekCredential]);

  const view = await renderSettings();
  try {
    await rowMenu("Manage provider");
    const rows = [
      ...view.container.querySelectorAll('[data-testid="model-provider-models"] button'),
    ].map((entry) => entry.textContent);
    expect(rows).toEqual(["DeepSeek Chat"]);
    await click(view.container.querySelector('button[aria-label="Back"]'));
    await click(
      section("main").querySelector(
        '[data-testid="model-role-row-1"] button[aria-label$=" options"]',
      ),
    );
    const items = [...document.querySelectorAll('[role="menuitem"]')].map(
      (entry) => entry.textContent,
    );
    expect(items).toContain("Manage provider");
    expect(items).toContain("Manage model");
  } finally {
    await view.unmount();
  }
});

it("returns to the provider list when a refresh removes the open model", async () => {
  vi.mocked(rpc.me).mockResolvedValue(account("openai-compatible", "model-a"));
  models.list.mockResolvedValue([compatibleEntry]);
  models.credentials.mockResolvedValue([compatibleCredential]);
  models.saveModelSettings.mockResolvedValue({ ok: true });
  const view = await renderSettings();
  try {
    await rowMenu("Manage model");
    expect(view.container.querySelector('[data-testid="model-settings-page"]')).not.toBeNull();
    models.credentials.mockResolvedValue([
      { ...compatibleCredential, modelId: "model-b", enabledModelIds: ["model-b"] },
    ]);
    await typeInto(labeled(view.container, "Maximum output tokens")!, "2000");
    await click(buttons(view.container, "Save").find((entry) => entry.textContent === "Save"));
    // The save, the refresh after it and the return to the list each take their own turn.
    await vi.waitFor(() =>
      expect(view.container.querySelector('[data-testid="model-settings-page"]')).toBeNull(),
    );
    expect(view.container.textContent).toContain("model-b");
    expect(labeled(view.container, "Maximum output tokens")).toBeNull();
  } finally {
    await view.unmount();
  }
});

it("resets a customized model to its defaults", async () => {
  models.list.mockResolvedValue([deepseekEntry]);
  models.credentials.mockResolvedValue([
    { ...deepseekCredential, modelSettings: { "deepseek-chat": { maxTokens: 4096 } } },
  ]);
  models.saveModelSettings
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValue({ ok: true });

  const view = await renderSettings();
  try {
    await rowMenu("Manage model");
    expect(labeled(view.container, "Maximum output tokens")?.value).toBe("4096");
    const reset = () =>
      click(
        buttons(view.container, "Reset to defaults").find(
          (entry) => entry.textContent === "Reset to defaults",
        ),
      );
    await reset();
    expect(vi.mocked(toast.error)).toHaveBeenCalledWith("offline");
    await reset();
    expect(models.saveModelSettings).toHaveBeenCalledWith({
      credentialId: "cred-deepseek",
      modelId: "deepseek-chat",
      settings: {},
    });
  } finally {
    await view.unmount();
  }
});

it("lets a model the catalog cannot describe read images and think", async () => {
  vi.mocked(rpc.me).mockResolvedValue(account("openai-compatible", "model-a"));
  models.list.mockResolvedValue([compatibleEntry]);
  models.credentials.mockResolvedValue([
    { ...compatibleCredential, modelLabels: { "model-a": "Local Vision" } },
  ]);
  models.saveModelSettings.mockResolvedValue({ ok: true });

  const view = await renderSettings();
  try {
    await rowMenu("Manage model");
    expect(view.container.textContent).toContain("Local Vision");
    expect(labeled(view.container, "Maximum output tokens")?.placeholder).toBe("4096");
    expect(labeled(view.container, "Maximum images per request")).toBeNull();
    await click(labeled(view.container, "Supports images"));
    expect(labeled(view.container, "Maximum images per request")).not.toBeNull();
    await click(buttons(view.container, "Save").find((entry) => entry.textContent === "Save"));
    expect(models.saveModelSettings).toHaveBeenCalledWith({
      credentialId: "cred-compatible",
      modelId: "model-a",
      settings: { images: true, reasoning: false },
    });
  } finally {
    await view.unmount();
  }
});

it("renaming a connection keeps unsaved form fields", async () => {
  models.credentials.mockResolvedValue([deepseekCredential]);
  models.rename.mockResolvedValue(undefined);

  const view = await renderSettings();
  try {
    await manage();
    await typeInto(keyField(view.container), "sk-half-typed");
    const nameInput = await renameField(view.container);
    await typeInto(nameInput, "Renamed");
    models.credentials.mockResolvedValue([{ ...deepseekCredential, label: "Renamed" }]);
    const nameForm = nameInput.closest("form");
    const nameSave = nameForm?.querySelector('button[type="submit"]');
    if (!(nameSave instanceof HTMLButtonElement)) throw new Error("Missing name save button");
    await click(nameSave);
    await act(async () => {
      for (let index = 0; index < 5; index += 1) await flush();
    });
    expect(models.rename).toHaveBeenCalledWith({
      credentialId: "cred-deepseek",
      label: "Renamed",
    });
    expect(titles(view.container)).toEqual(["DeepSeek (Renamed)"]);
    expect(keyField(view.container).value).toBe("sk-half-typed");
  } finally {
    await view.unmount();
  }
});

it("leaves the key field empty until a key is saved", async () => {
  const view = await renderSettings();
  try {
    await pick("Change Main model", "DeepSeek");
    const input = keyField(view.container);
    expect(input.value).toBe("");
    expect(input.placeholder).toBe("sk-…");
    expect(view.container.textContent).not.toContain(STORED_PLACEHOLDER);
  } finally {
    await view.unmount();
  }
});

it("keeps other Spaces accessible when this Space needs a first connection", async () => {
  vi.mocked(rpc.me).mockResolvedValue({
    ...account("deepseek", "deepseek-chat"),
    needsModel: true,
  });
  const view = await renderSettings();
  try {
    expect(section("main").querySelector('[data-testid="model-role-default"]')?.textContent).toBe(
      "Connect a model",
    );
    expect(view.container.querySelector('[data-testid="model-role-approval"]')).toBeNull();
    expect(view.container.querySelector('[data-testid="model-role-computer"]')).toBeNull();
    expect(view.container.querySelector('[data-testid="model-providers"]')).toBeNull();
    expect(view.container.querySelector('[data-testid="models-in-use"]')).not.toBeNull();
  } finally {
    await view.unmount();
  }

  vi.mocked(rpc.me).mockResolvedValue(account("deepseek", "deepseek-chat"));
  models.credentials.mockResolvedValue([deepseekCredential]);
  const connected = await renderSettings();
  try {
    expect(section("main").querySelector('[data-testid="model-role-default"]')).toBeNull();
    expect(
      section("main").querySelector('[data-testid="model-role-row-1"]')?.textContent,
    ).toContain("DeepSeek Chat");
  } finally {
    await connected.unmount();
  }
});

it("shows the approval model only in Auto", async () => {
  const asking = await renderSettings();
  try {
    expect(asking.container.querySelector('[data-testid="model-role-approval"]')).toBeNull();
  } finally {
    await asking.unmount();
  }
  autoReview.get.mockResolvedValue({
    mode: "auto",
    enabled: true,
    skipApprovals: false,
    checkerAvailable: false,
  });
  const auto = await renderSettings();
  try {
    await vi.waitFor(() =>
      expect(
        section("approval").querySelector('[data-testid="model-role-default"]')?.textContent,
      ).toBe("Choose a model"),
    );
  } finally {
    await auto.unmount();
  }
});

it("keeps the computer-use model out of sight while the main model can see", async () => {
  models.credentials.mockResolvedValue([deepseekCredential]);
  const view = await renderSettings();
  try {
    expect(section("main").textContent).toContain("DeepSeek Chat");
    expect(view.container.querySelector('[data-testid="model-role-computer"]')).toBeNull();
    // Someone who wants screen work on another model opens More models.
    await click(
      view.container.querySelector('[data-testid="more-models-section"] button[aria-expanded]'),
    );
    expect(
      section("computer").querySelector('[data-testid="model-role-default"]')?.textContent,
    ).toBe("Same as main model");
  } finally {
    await view.unmount();
  }
});

it("shows the computer-use model when the server could not tell whether the main model sees", async () => {
  models.credentials.mockResolvedValue([deepseekCredential]);
  const role = models.role.getMockImplementation()!;
  models.role.mockImplementation(async (input: { role: string }) => {
    const { seesImages: _unknown, ...view } = (await role(input)) as Record<string, unknown>;
    return view;
  });
  const view = await renderSettings();
  try {
    await vi.waitFor(() =>
      expect(view.container.querySelector('[data-testid="model-role-computer"]')).not.toBeNull(),
    );
  } finally {
    await view.unmount();
  }
});

it("shows the computer-use model when the main model cannot read images", async () => {
  models.credentials.mockResolvedValue([deepseekCredential]);
  // The server says whether the main model reads images, as runs decide it.
  const role = models.role.getMockImplementation()!;
  models.role.mockImplementation(async (input: { role: string }) => ({
    ...(await role(input)),
    ...(input.role === "main" ? { seesImages: false } : {}),
  }));
  const view = await renderSettings();
  try {
    await vi.waitFor(() =>
      expect(
        section("computer").querySelector('[data-testid="model-role-default"]')?.textContent,
      ).toBe("Choose a model that can see the screen"),
    );
  } finally {
    await view.unmount();
  }
});

it("connects a provider from Add fallback without replacing the main model, then picks its model", async () => {
  models.list.mockResolvedValue([deepseekEntry, openrouterEntry]);
  models.credentials.mockResolvedValue([deepseekCredential]);
  const view = await renderSettings();
  try {
    await openPicker("Add fallback");
    expect(pickerOptions()).toContain("OpenRouter");
    await choose("OpenRouter");
    expect(titles(view.container)).toEqual(["Connect OpenRouter"]);
    await typeInto(keyField(view.container), "sk-fixture-router");
    models.credentials.mockResolvedValue([
      deepseekCredential,
      {
        id: "cred-openrouter",
        provider: "openrouter",
        label: "OpenRouter",
        hasKey: true,
        isDefault: false,
        modelId: openrouterEntry.id,
      },
    ]);
    await click(buttons(view.container, "Connect API key")[0]);
    expect(models.connect).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "openrouter",
        apiKey: "sk-fixture-router",
        modelId: openrouterEntry.id,
        makeDefault: false,
      }),
    );
    // The key belongs to the provider; its models are then chosen in the reopened picker.
    expect(titles(view.container)).toEqual([]);
    expect(models.setRole).not.toHaveBeenCalled();
    expect(pickerOptions()).toEqual([openrouterEntry.label]);
    await choose(openrouterEntry.label);
    expect(models.setRole).toHaveBeenCalledTimes(1);
    // The unchanged main model is left out, so the save cannot rewrite it.
    const [saved] = vi.mocked(models.setRole).mock.calls[0]!;
    expect(saved).toMatchObject({
      role: "main",
      backups: [
        { provider: "openrouter", modelId: openrouterEntry.id, credentialId: "cred-openrouter" },
      ],
    });
    expect(saved).not.toHaveProperty("primary");
  } finally {
    await view.unmount();
  }
});

it("connects the main model from the empty default row as the space default", async () => {
  vi.mocked(rpc.me).mockResolvedValue({
    ...account("deepseek", "deepseek-chat"),
    needsModel: true,
  });
  const view = await renderSettings();
  try {
    await pick("Connect a model", "DeepSeek");
    expect(titles(view.container)).toEqual(["Connect DeepSeek"]);
    await typeInto(keyField(view.container), "sk-fixture-deepseek");
    const loads = models.role.mock.calls.length;
    await click(buttons(view.container, "Connect API key")[0]);
    expect(models.connect).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "deepseek",
        apiKey: "sk-fixture-deepseek",
        makeDefault: true,
        scope: "account",
      }),
    );
    // The connection already made it the main model, so the list reloads instead of writing.
    expect(models.setRole).not.toHaveBeenCalled();
    expect(models.role.mock.calls.length).toBeGreaterThan(loads);
    expect(titles(view.container)).toEqual([]);
  } finally {
    await view.unmount();
  }
});

it("clears a refused key's message once a new key is typed", async () => {
  models.connect.mockRejectedValueOnce(new Error("Incorrect API key provided"));
  vi.mocked(rpc.me).mockResolvedValue({
    ...account("deepseek", "deepseek-chat"),
    needsModel: false,
    starterCredits: true,
  });
  const view = await renderSettings();
  try {
    await pick("Connect a model", "DeepSeek");
    await typeInto(keyField(view.container), "sk-fixture-wrong");
    await click(buttons(view.container, "Connect API key")[0]);
    expect(view.container.textContent).toContain("Incorrect API key provided");
    expect(buttons(view.container, "Try with Rakazo credits")).toHaveLength(1);
    await typeInto(keyField(view.container), "sk-fixture-right");
    expect(view.container.textContent).not.toContain("Incorrect API key provided");
    expect(view.container.textContent).not.toContain("Try with Rakazo credits");
  } finally {
    await view.unmount();
  }
});

it("shows a Space only its own role lists and makes a new connection its main model there", async () => {
  vi.mocked(rpc.me).mockResolvedValue({
    ...account("deepseek", "deepseek-chat"),
    needsModel: true,
  });
  const view = await renderSettings(true, testQueryClient(), "space");
  try {
    expect(view.container.querySelector('[data-testid="model-role-main"]')).not.toBeNull();
    // Connections are the account's, so a Space does not list or add them.
    expect(view.container.querySelector('[data-testid="model-providers"]')).toBeNull();
    expect(models.role).toHaveBeenCalledWith(
      expect.objectContaining({ role: "main", scope: "space" }),
      expect.anything(),
    );
    await pick("Change Main model", "DeepSeek");
    await typeInto(keyField(view.container), "sk-fixture-deepseek");
    await click(buttons(view.container, "Connect API key")[0]);
    expect(models.connect).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "deepseek", makeDefault: true, scope: "space" }),
    );
  } finally {
    await view.unmount();
  }
});

it("shows Cloudflare account and gateway fields for a new and a saved connection", async () => {
  const entry = {
    provider: "cloudflare-ai-gateway",
    providerName: "Cloudflare AI Gateway",
    id: "workers-ai/@cf/meta/llama-3.1-8b-instruct",
    label: "Llama",
    billing: "API key",
    auth: "api-key" as const,
    authHint: "API key",
    routingFields: ["accountId" as const, "gatewayId" as const],
  };
  vi.mocked(rpc.me).mockResolvedValue(account(entry.provider, entry.id));
  models.list.mockResolvedValue([entry]);
  models.credentials.mockResolvedValue([]);

  const fresh = await renderSettings();
  try {
    await pick("Change Main model", "Cloudflare AI Gateway");
    const accountId = fresh.container.querySelector("#model-account-id");
    const gatewayId = fresh.container.querySelector("#model-gateway-id");
    expect(accountId).toBeInstanceOf(HTMLInputElement);
    expect(gatewayId).toBeInstanceOf(HTMLInputElement);
    expect((accountId as HTMLInputElement).value).toBe("");
    expect((gatewayId as HTMLInputElement).value).toBe("");
    expect(fresh.container.textContent).toContain("Account ID");
    expect(fresh.container.textContent).toContain("Gateway ID");
  } finally {
    await fresh.unmount();
  }

  models.credentials.mockResolvedValue([
    {
      id: "cred-cf",
      provider: entry.provider,
      label: "Cloudflare AI Gateway",
      hasKey: true,
      isDefault: true,
      accountId: "acct1234",
      gatewayId: "gateway-1",
      modelId: entry.id,
    },
  ]);
  const saved = await renderSettings();
  try {
    await manage();
    expect((saved.container.querySelector("#model-account-id") as HTMLInputElement).value).toBe(
      "acct1234",
    );
    expect((saved.container.querySelector("#model-gateway-id") as HTMLInputElement).value).toBe(
      "gateway-1",
    );
  } finally {
    await saved.unmount();
  }
});

it("offers zero data retention only where the provider supports it and saves it explicitly", async () => {
  const entry = {
    provider: "example-gateway",
    providerName: "Example Gateway",
    id: "example/model",
    label: "Example",
    billing: "API key",
    auth: "api-key" as const,
    authHint: "API key",
    dataRetentionControl: true as const,
  };
  const { dataRetentionControl: _control, ...withoutControl } = entry;
  const plain = { ...withoutControl, provider: "example-plain", providerName: "Example Plain" };
  const credential = {
    id: "cred-gw",
    provider: entry.provider,
    label: "Example Gateway",
    hasKey: true,
    isDefault: true,
    modelId: entry.id,
  };
  vi.mocked(rpc.me).mockResolvedValue(account(entry.provider, entry.id));
  models.list.mockResolvedValue([entry, plain]);
  models.credentials.mockResolvedValue([credential]);
  models.connect.mockResolvedValue({ ...credential, zeroDataRetention: true });

  const view = await renderSettings();
  try {
    await manage();
    const toggle = () => view.container.querySelector("[role='switch']");
    expect(toggle()?.getAttribute("aria-checked")).toBe("false");
    expect(() => buttons(view.container, "Save")).toThrow("Missing button");
    await click(toggle());
    expect(toggle()?.getAttribute("aria-checked")).toBe("true");
    await click(buttons(view.container, "Save")[0]);
    expect(models.connect).toHaveBeenLastCalledWith(
      expect.objectContaining({
        provider: entry.provider,
        zeroDataRetention: true,
        credentialId: credential.id,
      }),
    );
    expect(models.connect.mock.lastCall?.[0]).not.toHaveProperty("apiKey");
  } finally {
    await view.unmount();
  }

  models.credentials.mockResolvedValue([{ ...credential, zeroDataRetention: true }]);
  const saved = await renderSettings();
  try {
    await manage();
    const toggle = saved.container.querySelector("[role='switch']");
    expect(toggle?.getAttribute("aria-checked")).toBe("true");
    await click(toggle);
    await click(buttons(saved.container, "Save")[0]);
    expect(models.connect).toHaveBeenLastCalledWith(
      expect.objectContaining({ zeroDataRetention: false }),
    );
  } finally {
    await saved.unmount();
  }

  vi.mocked(rpc.me).mockResolvedValue(account(plain.provider, plain.id));
  models.credentials.mockResolvedValue([{ ...credential, provider: plain.provider }]);
  const unsupported = await renderSettings();
  try {
    await manage();
    expect(unsupported.container.querySelector("[role='switch']")).toBeNull();
  } finally {
    await unsupported.unmount();
  }
});

it("shows a stored OpenAI-compatible key and stays empty when none is saved", async () => {
  vi.mocked(rpc.me).mockResolvedValue(account("openai-compatible", "deepseek-chat"));
  models.list.mockResolvedValue([compatibleEntry]);
  models.credentials.mockResolvedValue([
    {
      id: "cred-compatible",
      provider: "openai-compatible",
      label: "DeepSeek",
      hasKey: true,
      isDefault: true,
      baseUrl: "https://api.deepseek.com/v1",
      modelId: "deepseek-chat",
    },
  ]);

  const stored = await renderSettings();
  try {
    await manage();
    const input = compatibleKeyField(stored.container);
    expect(input.value).toBe("");
    expect(input.placeholder).toBe(STORED_PLACEHOLDER);
  } finally {
    await stored.unmount();
  }

  models.credentials.mockResolvedValue([
    {
      id: "cred-compatible",
      provider: "openai-compatible",
      label: "Local",
      hasKey: false,
      isDefault: true,
      baseUrl: "http://127.0.0.1:8000/v1",
      modelId: "local-model",
    },
  ]);
  const empty = await renderSettings();
  try {
    await manage();
    const input = compatibleKeyField(empty.container);
    expect(input.value).toBe("");
    expect(input.placeholder).toBe("Optional");
  } finally {
    await empty.unmount();
  }
});

/**
 * Accessible name per accname: aria-labelledby wins, and a labelling element's
 * text includes the control's own aria-label when the control sits inside it.
 */
function accessibleName(element: Element) {
  const ids = element.getAttribute("aria-labelledby")?.split(/\s+/) ?? [];
  if (!ids.length) return element.getAttribute("aria-label") ?? "";
  return ids
    .map((id) => {
      const label = document.getElementById(id);
      if (!label) return "";
      const own = label.contains(element) ? element.getAttribute("aria-label") : null;
      return [label.textContent, own].filter(Boolean).join(" ");
    })
    .join(" ");
}

/** The checkbox whose accessible name is exactly `id`. */
function modelCheckbox(container: HTMLElement, id: string) {
  const found = [...container.querySelectorAll("[role='checkbox']")].find(
    (entry) => accessibleName(entry) === id,
  );
  if (!(found instanceof HTMLElement)) throw new Error(`Missing model checkbox: ${id}`);
  return {
    element: found,
    get checked() {
      return found.getAttribute("aria-checked") === "true";
    },
    get disabled() {
      return found.getAttribute("aria-disabled") === "true" || found.hasAttribute("data-disabled");
    },
    click: () => found.click(),
  };
}

const compatibleCredential = {
  id: "cred-compatible",
  provider: "openai-compatible",
  label: "Local",
  hasKey: false,
  isDefault: true,
  baseUrl: "http://127.0.0.1:8000/v1",
  modelId: "model-a",
  enabledModelIds: ["model-a"],
};

/** Renders a saved compatible connection as the main model and opens its dialog. */
async function renderCompatible(credential: object = compatibleCredential) {
  vi.mocked(rpc.me).mockResolvedValue(account("openai-compatible", "model-a"));
  models.list.mockResolvedValue([compatibleEntry]);
  models.credentials.mockResolvedValue([credential]);
  const view = await renderSettings();
  await manage();
  return view;
}

async function renderCompatibleWithProbe(probed: string[]) {
  models.probeOpenAiCompatible.mockResolvedValue({ models: probed });
  const view = await renderCompatible();
  await act(async () => vi.waitFor(() => expect(models.probeOpenAiCompatible).toHaveBeenCalled()));
  return view;
}

it("sends the ticked models other than the default when an OpenAI-compatible endpoint saves", async () => {
  const view = await renderCompatibleWithProbe(["model-a", "model-b", "model-c"]);
  try {
    expect(modelCheckbox(view.container, "model-b").checked).toBe(false);
    await act(async () => {
      modelCheckbox(view.container, "model-b").click();
    });
    expect(modelCheckbox(view.container, "model-b").checked).toBe(true);
    await click(buttons(view.container, "Save")[0]);
    expect(models.connect).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "openai-compatible",
        modelId: "model-a",
        enabledModelIds: ["model-b"],
      }),
    );
  } finally {
    await view.unmount();
  }
});

it("keeps the default model checked and disabled", async () => {
  const view = await renderCompatibleWithProbe(["model-a", "model-b"]);
  try {
    const defaultBox = modelCheckbox(view.container, "model-a");
    expect(defaultBox.checked).toBe(true);
    expect(defaultBox.disabled).toBe(true);
    await act(async () => {
      defaultBox.click();
    });
    expect(modelCheckbox(view.container, "model-a").checked).toBe(true);
    expect(modelCheckbox(view.container, "model-b").disabled).toBe(false);
  } finally {
    await view.unmount();
  }
});

it("filters the models a probe found and keeps a hidden tick", async () => {
  const probed = Array.from({ length: 12 }, (_, index) => `model-${index + 1}`);
  const view = await renderCompatibleWithProbe(probed);
  try {
    const rowNames = () =>
      [
        ...(view.container
          .querySelector('[data-testid="compatible-model-rows"]')
          ?.querySelectorAll("[role='checkbox']") ?? []),
      ].map(accessibleName);
    const search = view.container.querySelector("input[aria-label='Search models']");
    if (!(search instanceof HTMLInputElement)) throw new Error("Missing model search");
    expect(rowNames()).toHaveLength(13);
    await act(async () => {
      modelCheckbox(view.container, "model-7").click();
    });
    await typeInto(search, "model-1");
    expect(rowNames()).toEqual(["model-1", "model-10", "model-11", "model-12"]);
    await typeInto(search, "");
    expect(modelCheckbox(view.container, "model-7").checked).toBe(true);
  } finally {
    await view.unmount();
  }
});

it("lists saved models as checked rows before the server is probed", async () => {
  const view = await renderCompatible({
    ...compatibleCredential,
    enabledModelIds: ["model-a", "model-b"],
  });
  try {
    expect(modelCheckbox(view.container, "model-b").checked).toBe(true);
    await click(view.container.querySelector('[role="combobox"][aria-label="Models from server"]'));
    expect(pickerOptions()).toEqual(["model-a", "model-b", "Other model…"]);
  } finally {
    await view.unmount();
  }
});

it("offers a saved compatible model in the main picker and uses it", async () => {
  vi.mocked(rpc.me).mockResolvedValue(account("openai-compatible", "model-a"));
  models.list.mockResolvedValue([compatibleEntry]);
  models.credentials.mockResolvedValue([
    { ...compatibleCredential, enabledModelIds: ["model-a", "model-b"] },
  ]);
  const view = await renderSettings();
  try {
    await openPicker("Change model-a");
    expect(pickerOptions()).toEqual(expect.arrayContaining(["model-a", "model-b"]));
    await choose("model-b");
    expect(models.setRole).toHaveBeenCalledWith(
      expect.objectContaining({
        role: "main",
        primary: {
          provider: "openai-compatible",
          modelId: "model-b",
          credentialId: "cred-compatible",
        },
        backups: [],
      }),
      expect.anything(),
    );
  } finally {
    await view.unmount();
  }
});

it("names each model checkbox by its id alone", async () => {
  const view = await renderCompatibleWithProbe(["model-a", "model-b"]);
  try {
    const names = [
      ...view.container.querySelectorAll("[data-testid='compatible-model-rows'] [role='checkbox']"),
    ].map(accessibleName);
    expect(names).toEqual(["model-a", "model-b"]);
  } finally {
    await view.unmount();
  }
});

it("offers a searchable compatible server when hosted models name their own service", async () => {
  const presets = [
    { name: "Ollama Cloud", baseUrl: "https://ollama.com/v1" },
    { name: "Concentrate AI", baseUrl: "https://api.concentrate.ai/v1" },
    { name: "DeepInfra", baseUrl: "https://api.deepinfra.com/v1/openai" },
  ];
  const hosted = {
    ...compatibleEntry,
    id: "hosted-model",
    label: "Hosted model",
    providerName: "Concentrate AI",
    placeholder: false,
    managed: true,
    endpointPresets: presets,
  };
  models.list.mockResolvedValue([
    hosted,
    { ...hosted, id: "another-hosted-model" },
    ...Array.from({ length: 8 }, (_, index) => ({
      ...deepseekEntry,
      provider: `fixture-${index}`,
      providerName: `Provider ${index + 1}`,
      id: `model-${index}`,
    })),
  ]);
  const view = await renderSettings();
  try {
    await click(buttons(providersSection() as HTMLElement, "Add provider")[0]);
    const options = pickerOptions();
    expect(options.filter((name) => name === "OpenAI-compatible")).toHaveLength(1);
    for (const preset of presets)
      expect(options.filter((name) => name === preset.name)).toHaveLength(1);
    expect(options).toContain("Provider 1");

    const search = document.querySelector<HTMLInputElement>('input[placeholder="Search"]');
    if (!search) throw new Error("Missing provider search");
    await typeInto(search, "compatible");
    expect(pickerOptions()).toEqual(["OpenAI-compatible"]);
    await choose("OpenAI-compatible");
    expect(titles(view.container)).toEqual(["Connect OpenAI-compatible"]);
    expect(
      view.container.querySelector<HTMLInputElement>(
        'input[aria-label="OpenAI-compatible server URL"]',
      )?.value,
    ).toBe("");

    await click(buttons(providersSection() as HTMLElement, "Add provider")[0]);
    await choose("Concentrate AI");
    expect(titles(view.container)).toEqual(["Connect Concentrate AI"]);
    expect(
      view.container.querySelector('input[aria-label="OpenAI-compatible server URL"]'),
    ).toBeNull();
  } finally {
    await view.unmount();
  }
});

it("lists not-connected providers by name alone", async () => {
  models.list.mockResolvedValue([deepseekEntry, compatibleEntry]);
  const view = await renderSettings();
  try {
    await openPicker("Change Main model");
    expect(pickerOptions()).toEqual(["DeepSeek", "Ollama Cloud", "OpenAI-compatible"]);
    expect(document.querySelectorAll("[cmdk-group-heading]")).toHaveLength(0);
  } finally {
    await view.unmount();
  }
});

it("keeps a saved model listed, unticked, after a refused save", async () => {
  models.connect.mockRejectedValue(new Error("In use by Helper"));
  const view = await renderCompatible({
    ...compatibleCredential,
    enabledModelIds: ["model-a", "model-b"],
  });
  try {
    await act(async () => {
      modelCheckbox(view.container, "model-b").click();
    });
    await click(buttons(view.container, "Save")[0]);
    expect(models.connect).toHaveBeenCalledWith(
      expect.objectContaining({ modelId: "model-a", enabledModelIds: [] }),
    );
    expect(view.container.textContent).toContain("In use by Helper");
    expect(modelCheckbox(view.container, "model-b").checked).toBe(false);
  } finally {
    await view.unmount();
  }
});

it("hides a credential in a refused save's message", async () => {
  models.connect.mockRejectedValue(
    new Error("Incorrect API key provided: example-1234. Check the key."),
  );
  const view = await renderCompatible({
    ...compatibleCredential,
    enabledModelIds: ["model-a", "model-b"],
  });
  try {
    await act(async () => {
      modelCheckbox(view.container, "model-b").click();
    });
    await click(buttons(view.container, "Save")[0]);
    expect(view.container.textContent).toContain("Incorrect API key provided: •••. Check the key.");
    expect(view.container.textContent).not.toContain("example-1234");
  } finally {
    await view.unmount();
  }
});

it("leaves a refused save's message behind with its provider page", async () => {
  models.connect.mockRejectedValue(new Error("In use by Helper"));
  const view = await renderCompatible({
    ...compatibleCredential,
    enabledModelIds: ["model-a", "model-b"],
  });
  try {
    await act(async () => {
      modelCheckbox(view.container, "model-b").click();
    });
    await click(buttons(view.container, "Save")[0]);
    expect(view.container.textContent).toContain("In use by Helper");
    await click(view.container.querySelector('button[aria-label="Back"]'));
    expect(view.container.textContent).not.toContain("In use by Helper");
  } finally {
    await view.unmount();
  }
});

it("leaves a refused key's message behind with a connection form closed while it saves", async () => {
  const finishSave = deferred<unknown>();
  models.connect.mockImplementationOnce(() => finishSave.promise);
  const view = await renderSettings();
  try {
    await click(buttons(view.container, "Add provider")[0]);
    await choose("DeepSeek");
    await typeInto(keyField(view.container), "sk-fixture-wrong");
    await click(buttons(view.container, "Connect API key")[0]);
    await click(
      view.container.querySelector('[data-testid="model-connection"] button[aria-label="Close"]'),
    );
    await act(async () => {
      finishSave.reject(new Error("Incorrect API key provided"));
    });
    expect(view.container.textContent).not.toContain("Incorrect API key provided");
  } finally {
    await view.unmount();
  }
});

function baseUrlField(container: HTMLElement) {
  const input = container.querySelector("#model-base-url");
  if (!(input instanceof HTMLInputElement)) throw new Error("Missing server URL field");
  return input;
}

it("drops the saved ticks and rows when the server URL changes, and restores them on the saved URL", async () => {
  const view = await renderCompatible({
    ...compatibleCredential,
    enabledModelIds: ["model-a", "model-b"],
  });
  try {
    await typeInto(baseUrlField(view.container), "http://other.test/v1");
    expect(() => modelCheckbox(view.container, "model-b")).toThrow();
    await typeInto(baseUrlField(view.container), compatibleCredential.baseUrl);
    expect(modelCheckbox(view.container, "model-b").checked).toBe(true);
    await typeInto(baseUrlField(view.container), "http://other.test/v1");
    await click(buttons(view.container, "Save")[0]);
    expect(models.connect).toHaveBeenCalledWith(
      expect.objectContaining({ baseUrl: "http://other.test/v1", enabledModelIds: [] }),
    );
  } finally {
    await view.unmount();
  }
});

it("probes with the editing credential id without sending saved header values", async () => {
  const view = await renderCompatibleWithProbe(["model-a"]);
  try {
    expect(models.probeOpenAiCompatible).toHaveBeenCalledWith({
      baseUrl: compatibleCredential.baseUrl,
      apiKey: undefined,
      headers: undefined,
      apiProtocol: "chat-completions",
      credentialId: compatibleCredential.id,
    });
  } finally {
    await view.unmount();
  }
});

function protocolField(container: HTMLElement) {
  const trigger = container.querySelector<HTMLElement>('[role="combobox"][aria-label="Protocol"]');
  if (!trigger) throw new Error("Missing protocol select");
  return trigger;
}

it("offers the three wire protocols only on a custom endpoint, keeping the saved choice", async () => {
  const view = await renderCompatible({
    ...compatibleCredential,
    apiProtocol: "anthropic-messages",
  });
  try {
    expect(protocolField(view.container).textContent).toBe("Anthropic Messages");
    await click(protocolField(view.container));
    expect(pickerOptions()).toEqual(["Chat Completions", "Responses", "Anthropic Messages"]);
    await choose("Responses");
    await click(buttons(view.container, "Save")[0]);
    expect(models.connect).toHaveBeenLastCalledWith(
      expect.objectContaining({ apiProtocol: "responses" }),
    );
  } finally {
    await view.unmount();
  }

  // A catalog provider's connection has no protocol choice.
  vi.mocked(rpc.me).mockResolvedValue(account("deepseek", "deepseek-chat"));
  models.list.mockResolvedValue([deepseekEntry]);
  models.credentials.mockResolvedValue([deepseekCredential]);
  const catalog = await renderSettings();
  try {
    await manage();
    expect(catalog.container.querySelector('[aria-label="Protocol"]')).toBeNull();
  } finally {
    await catalog.unmount();
  }
});

it("clears the typed key when choosing Messages changes the gateway path", async () => {
  models.probeOpenAiCompatible.mockResolvedValue({ models: ["model-a"] });
  const view = await renderCompatible();
  try {
    const baseUrl = "https://gateway.example.test/team/v1";
    await typeInto(baseUrlField(view.container), `${baseUrl}/messages`);
    await typeInto(compatibleKeyField(view.container), "fixture-key");
    await click(protocolField(view.container));
    await choose("Anthropic Messages");
    expect(baseUrlField(view.container).value).toBe(baseUrl);
    expect(compatibleKeyField(view.container).value).toBe("");
    await act(async () =>
      vi.waitFor(() =>
        expect(models.probeOpenAiCompatible).toHaveBeenLastCalledWith(
          expect.objectContaining({
            baseUrl,
            apiKey: undefined,
            apiProtocol: "anthropic-messages",
          }),
        ),
      ),
    );
  } finally {
    await view.unmount();
  }
});

it("keeps the chosen protocol when the endpoint changes and probes with it", async () => {
  models.probeOpenAiCompatible.mockResolvedValue({ models: ["model-a"] });
  const view = await renderCompatible({
    ...compatibleCredential,
    apiProtocol: "anthropic-messages",
  });
  try {
    await typeInto(baseUrlField(view.container), "http://127.0.0.1:9000/v1");
    expect(protocolField(view.container).textContent).toBe("Anthropic Messages");
    await act(async () =>
      vi.waitFor(() => expect(models.probeOpenAiCompatible).toHaveBeenCalled()),
    );
    expect(models.probeOpenAiCompatible).toHaveBeenLastCalledWith(
      expect.objectContaining({ apiProtocol: "anthropic-messages" }),
    );
  } finally {
    await view.unmount();
  }
});

it("shows saved header names only, preserves untouched headers and explicitly clears removed headers", async () => {
  const view = await renderCompatible({ ...compatibleCredential, headerNames: ["x-session"] });
  try {
    const name = view.container.querySelector(
      'input[aria-label="Header name"]',
    ) as HTMLInputElement;
    const value = view.container.querySelector(
      'input[aria-label="Header value"]',
    ) as HTMLInputElement;
    expect(name.value).toBe("x-session");
    expect(value.type).toBe("password");
    expect(value.placeholder).toBe("••••••••");
    expect(value.value).toBe("");
    await click(buttons(view.container, "Save")[0]);
    expect(models.connect).toHaveBeenLastCalledWith(
      expect.objectContaining({ headers: undefined }),
    );
    await click(view.container.querySelector('button[aria-label="Remove header"]'));
    await click(buttons(view.container, "Save")[0]);
    expect(models.connect).toHaveBeenLastCalledWith(expect.objectContaining({ headers: {} }));
  } finally {
    await view.unmount();
  }
});

it.each([" http://127.0.0.1:8000/v1 ", "http://127.0.0.1:8000/v1/", "http://127.0.0.1:8000"])(
  "preserves saved header rows at the equivalent endpoint %s",
  async (endpoint) => {
    const view = await renderCompatible({
      ...compatibleCredential,
      headerNames: ["x-session", "x-route"],
    });
    try {
      await typeInto(baseUrlField(view.container), endpoint);
      const names = view.container.querySelectorAll<HTMLInputElement>(
        'input[aria-label="Header name"]',
      );
      const values = view.container.querySelectorAll<HTMLInputElement>(
        'input[aria-label="Header value"]',
      );
      expect([...names].map((input) => input.value)).toEqual(["x-session", "x-route"]);
      expect([...values].map((input) => input.placeholder)).toEqual(["••••••••", "••••••••"]);
      expect([...values].map((input) => input.value)).toEqual(["", ""]);
      await typeInto(values[0]!, "fake-session-secret");
      // Editing one saved header must retain the other row and require its value too.
      expect(buttons(view.container, "Save")[0]?.disabled).toBe(true);
      await typeInto(values[1]!, "fake-routing-secret");
      await click(buttons(view.container, "Save")[0]);
      expect(models.connect).toHaveBeenLastCalledWith(
        expect.objectContaining({
          headers: { "x-session": "fake-session-secret", "x-route": "fake-routing-secret" },
        }),
      );
    } finally {
      await view.unmount();
    }
  },
);

it("does not inherit saved header rows or placeholders at another origin", async () => {
  const view = await renderCompatible({ ...compatibleCredential, headerNames: ["x-session"] });
  try {
    await typeInto(baseUrlField(view.container), "http://other.test/v1");
    expect(view.container.querySelector('input[aria-label="Header name"]')).toBeNull();
    await click(buttons(view.container, "Add header")[0]);
    await typeInto(
      view.container.querySelector<HTMLInputElement>('input[aria-label="Header name"]')!,
      "x-session",
    );
    const value = view.container.querySelector<HTMLInputElement>(
      'input[aria-label="Header value"]',
    )!;
    expect(value.placeholder).toBe("Header value");
  } finally {
    await view.unmount();
  }
});

it("disables Save for invalid custom header names", async () => {
  const view = await renderCompatibleWithProbe(["model-a"]);
  try {
    await click(buttons(view.container, "Add header")[0]);
    const name = view.container.querySelector(
      'input[aria-label="Header name"]',
    ) as HTMLInputElement;
    const value = view.container.querySelector(
      'input[aria-label="Header value"]',
    ) as HTMLInputElement;
    await typeInto(name, "Authorization");
    await typeInto(value, "long-session-secret");
    expect(buttons(view.container, "Save")[0]?.disabled).toBe(true);
    await typeInto(name, "bad name");
    expect(buttons(view.container, "Save")[0]?.disabled).toBe(true);
  } finally {
    await view.unmount();
  }
});

it("opens the Ollama preset with a required key and saves a compatible connection", async () => {
  HTMLElement.prototype.scrollTo = vi.fn();
  models.list.mockResolvedValue([compatibleEntry]);
  models.credentials.mockResolvedValue([]);
  models.probeOpenAiCompatible.mockResolvedValue({ models: ["fixture-model"] });
  const view = await renderSettings(false);
  try {
    await pick("Change Main model", "Ollama Cloud");
    expect(titles(view.container)).toContain("Connect Ollama Cloud");
    expect(
      view.container.querySelector('input[aria-label="OpenAI-compatible server URL"]'),
    ).toBeNull();
    expect(
      [...view.container.querySelectorAll("button")].filter(
        (row) => row.textContent === "Setup help",
      ),
    ).toHaveLength(0);
    expect(
      [...view.container.querySelectorAll("button")].filter((row) => row.textContent === "API key"),
    ).toHaveLength(0);
    const key = view.container.querySelector('input[aria-label="API key"]') as HTMLInputElement;
    expect(key.required).toBe(true);
    await typeInto(key, "fake-fixture-key");
    await act(async () =>
      vi.waitFor(() => expect(models.probeOpenAiCompatible).toHaveBeenCalled()),
    );
    expect(models.probeOpenAiCompatible).toHaveBeenCalledWith(
      expect.objectContaining({ baseUrl: "https://ollama.com/v1", apiKey: "fake-fixture-key" }),
    );
    // Nothing is chosen for the user: Save waits for a model.
    expect(buttons(view.container, "Save")[0]!.disabled).toBe(true);
    await click(view.container.querySelector('[role="combobox"][aria-label="Models from server"]'));
    await choose("fixture-model");
    await click(buttons(view.container, "Save")[0]);
    expect(models.connect).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "openai-compatible",
        baseUrl: "https://ollama.com/v1",
        apiKey: "fake-fixture-key",
        modelId: "fixture-model",
        makeDefault: true,
      }),
    );
  } finally {
    await view.unmount();
  }
});

it("offers a saved Ollama connection's models without the Ollama preset", async () => {
  models.list.mockResolvedValue([compatibleEntry]);
  models.credentials.mockResolvedValue([
    {
      id: "fixture",
      label: "OpenAI-compatible",
      provider: "openai-compatible",
      modelId: "fixture-model",
      baseUrl: "https://ollama.com/",
      endpointName: "Ollama Cloud",
      hasKey: true,
    },
  ]);
  const view = await renderSettings(false);
  try {
    await openPicker("Change Main model");
    expect(pickerOptions()).toEqual(["fixture-model"]);
  } finally {
    await view.unmount();
  }
});

it("keeps the Ollama preset to connect beside a saved local connection", async () => {
  models.list.mockResolvedValue([compatibleEntry]);
  models.credentials.mockResolvedValue([
    {
      id: "fixture",
      label: "OpenAI-compatible",
      provider: "openai-compatible",
      modelId: "fixture-model",
      baseUrl: "http://127.0.0.1:8000/v1",
      hasKey: false,
    },
  ]);
  const view = await renderSettings(false);
  try {
    await openPicker("Change Main model");
    expect(pickerOptions()).toEqual(["fixture-model", "Ollama Cloud"]);
    await choose("Ollama Cloud");
    expect(
      view.container.querySelector('input[aria-label="OpenAI-compatible server URL"]'),
    ).toBeNull();
  } finally {
    await view.unmount();
  }
});

it("keeps the optional API key collapsible for generic compatible servers", async () => {
  models.list.mockResolvedValue([compatibleEntry]);
  models.credentials.mockResolvedValue([]);
  const view = await renderSettings(false);
  try {
    await pick("Change Main model", "OpenAI-compatible");
    const row = buttons(view.container, "API key")[0]!;
    expect(row.getAttribute("aria-expanded")).toBe("false");
    expect(row.querySelector("svg")).not.toBeNull();
    await act(async () => row.click());
    expect(row.getAttribute("aria-expanded")).toBe("true");
  } finally {
    await view.unmount();
  }
});

it("requires a key for a hosted URL pasted into a custom connection", async () => {
  models.list.mockResolvedValue([compatibleEntry]);
  models.credentials.mockResolvedValue([]);
  const view = await renderSettings(false);
  try {
    await pick("Change Main model", "OpenAI-compatible");
    await typeInto(baseUrlField(view.container), "https://ollama.com");
    const model = view.container.querySelector<HTMLInputElement>('input[aria-label="Model id"]')!;
    await typeInto(model, "fixture-model");
    expect(baseUrlField(view.container).value).toBe("https://ollama.com");
    const key = view.container.querySelector<HTMLInputElement>('input[aria-label="API key"]')!;
    expect(key.required).toBe(true);
    expect(buttons(view.container, "Save")[0]?.disabled).toBe(true);
    await typeInto(key, "fake-fixture-key");
    expect(buttons(view.container, "Save")[0]?.disabled).toBe(false);
  } finally {
    await view.unmount();
  }
});

it("keeps Save enabled with a saved Ollama key and keeps the endpoint fixed", async () => {
  vi.mocked(rpc.me).mockResolvedValue(account("openai-compatible", "fixture-model"));
  models.list.mockResolvedValue([compatibleEntry]);
  models.credentials.mockResolvedValue([
    {
      id: "fixture",
      label: "OpenAI-compatible",
      provider: "openai-compatible",
      modelId: "fixture-model",
      baseUrl: "https://ollama.com/v1",
      endpointName: "Ollama Cloud",
      hasKey: true,
    },
  ]);
  const view = await renderSettings(false);
  try {
    await manage();
    expect(titles(view.container)).toContain("Ollama Cloud");
    expect(
      view.container.querySelector('input[aria-label="OpenAI-compatible server URL"]'),
    ).toBeNull();
    expect(buttons(view.container, "Save")[0]?.disabled).toBe(false);
  } finally {
    await view.unmount();
  }
});

it.each([
  [undefined, false, "Sign in with ChatGPT"],
  ["oauth", false, "Sign in again"],
  ["oauth", true, "Sign in again"],
] as const)(
  "offers sign-in before connecting and Sign in again on connected subscriptions (%s, %s)",
  async (authKind, reconnectRequired, expectedLabel) => {
    vi.mocked(rpc.me).mockResolvedValue(account("openai-codex", "fixture-model"));
    models.list.mockResolvedValue([
      {
        provider: "openai-codex",
        providerName: "ChatGPT",
        id: "fixture-model",
        label: "Fixture model",
        billing: "Subscription",
        auth: "oauth",
        signIn: "device-code",
        oauthLabel: "Sign in with ChatGPT",
      },
    ]);
    models.credentials.mockResolvedValue(
      authKind
        ? [
            {
              id: "fixture",
              label: "ChatGPT",
              provider: "openai-codex",
              modelId: "fixture-model",
              authKind,
              reconnectRequired,
            },
          ]
        : [],
    );
    const view = await renderSettings();
    try {
      if (authKind) await manage();
      else await pick("Change Main model", "ChatGPT");
      const signIn = [...view.container.querySelectorAll("button")].filter(
        (entry) => entry.textContent === expectedLabel,
      );
      expect(signIn).toHaveLength(1);
      expect(view.container.textContent).not.toContain("Test connection");
    } finally {
      await view.unmount();
    }
  },
);

it("folds the key form behind Or paste an API key once a subscription is signed in", async () => {
  vi.mocked(rpc.me).mockResolvedValue(account("anthropic", "claude-fixture"));
  models.list.mockResolvedValue([
    {
      provider: "anthropic",
      providerName: "Anthropic",
      id: "claude-fixture",
      label: "Claude fixture",
      billing: "",
      signIn: "auth-url",
    },
  ]);
  models.credentials.mockResolvedValue([
    {
      id: "fixture",
      label: "Anthropic",
      provider: "anthropic",
      modelId: "claude-fixture",
      hasKey: false,
      authKind: "oauth",
    },
  ]);
  const view = await renderSettings();
  try {
    await manage();
    expect(view.container.querySelector("#model-api-key")).toBeNull();
    await click(buttons(view.container, "Or paste an API key")[0]);
    const field = keyField(view.container);
    const description = () =>
      document.getElementById(field.getAttribute("aria-describedby") ?? "")?.textContent?.trim();
    expect(buttons(view.container, "Connect API key")).toHaveLength(1);
    expect(description()).toBe("");
    await typeInto(field, "fixture-key");
    expect(description()).toBeTruthy();
    await typeInto(field, "");
    expect(description()).toBe("");
    expect(view.container.textContent).not.toContain("Replace API key");
  } finally {
    await view.unmount();
  }
});

function providersSection() {
  const found = document.querySelector('[data-testid="model-providers"]');
  if (!found) throw new Error("Missing Providers section");
  return found as HTMLElement;
}

/** The connection names the Providers list shows, in order. */
function providerNames() {
  return [...providersSection().querySelectorAll('[data-testid="provider-row-name"]')].map(
    (entry) => entry.textContent,
  );
}

/** Opens a connection's page from the Providers list. */
async function openProvider(name: string) {
  await click(
    [...providersSection().querySelectorAll('[data-testid="provider-row-name"]')]
      .find((entry) => entry.textContent === name)
      ?.closest("button"),
  );
}

const workCredential = {
  ...deepseekCredential,
  id: "cred-deepseek-work",
  label: "Work",
  isDefault: false,
};

it("lists every connection under Providers and adds another for a connected provider", async () => {
  models.credentials.mockResolvedValue([deepseekCredential, workCredential]);
  const view = await renderSettings();
  try {
    expect(providerNames()).toEqual(["DeepSeek", "DeepSeek (Work)"]);
    await click(buttons(providersSection() as HTMLElement, "Add provider")[0]);
    expect(pickerOptions()).toContain("DeepSeek");
    await choose("DeepSeek");
    expect(titles(view.container)).toEqual(["Connect DeepSeek"]);
    expect(keyField(view.container).placeholder).toBe("sk-…");
    await typeInto(keyField(view.container), "sk-fixture-personal");
    await click(buttons(view.container, "Connect API key")[0]);
    expect(models.connect).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "deepseek",
        apiKey: "sk-fixture-personal",
        credentialId: null,
        makeDefault: false,
      }),
    );
    expect(models.setRole).not.toHaveBeenCalled();
    expect(titles(view.container)).toEqual([]);
  } finally {
    await view.unmount();
  }
});

it("lists Claude and ChatGPT subscriptions at the top of Add provider with icons and supports adding a second Claude subscription or Anthropic API key", async () => {
  models.list.mockResolvedValue([
    {
      provider: "openai-codex",
      providerName: "OpenAI Codex",
      subscriptionName: "ChatGPT subscription",
      auth: "oauth",
      signIn: "device-code",
      oauthLabel: "Sign in with ChatGPT",
      id: "gpt-6",
      label: "GPT-6",
    },
    {
      provider: "anthropic",
      providerName: "Anthropic",
      subscriptionName: "Claude subscription",
      auth: "both",
      signIn: "auth-url",
      oauthLabel: "Sign in with Claude",
      id: "claude-opus",
      label: "Claude Opus",
    },
    { provider: "openai", providerName: "OpenAI", id: "gpt-6", label: "GPT-6" },
    { provider: "openrouter", providerName: "OpenRouter", id: "or-1", label: "OR 1" },
    { provider: "google", providerName: "Google", id: "gemini", label: "Gemini" },
    deepseekEntry,
  ]);
  models.credentials.mockResolvedValue([
    {
      id: "cred-claude-1",
      label: "Anthropic",
      provider: "anthropic",
      modelId: "claude-opus",
      hasKey: false,
      authKind: "oauth",
    },
  ]);
  const view = await renderSettings();
  try {
    await click(buttons(providersSection() as HTMLElement, "Add provider")[0]);
    expect(pickerOptions()).toEqual([
      "ChatGPT subscription",
      "Claude subscription",
      "OpenAI API",
      "Anthropic API",
      "OpenRouter",
      "Google",
      "DeepSeek",
    ]);
    const items = [...document.querySelectorAll("[cmdk-item]")];
    expect(items.every((item) => item.querySelector("svg") !== null)).toBe(true);

    // Picking Claude subscription opens the sign-in form directly so a 2nd subscription can be added.
    await choose("Claude subscription");
    expect(titles(view.container)).toEqual(["Connect Claude subscription"]);
    expect(buttons(view.container, "Sign in with Claude")).toHaveLength(1);
    expect(view.container.querySelector("#model-api-key")).toBeNull();

    // Picking Anthropic API opens the API key form directly without sign-in.
    await click(buttons(providersSection() as HTMLElement, "Add provider")[0]);
    await choose("Anthropic API");
    expect(titles(view.container)).toEqual(["Connect Anthropic"]);
    expect(view.container.textContent).not.toContain("Sign in with Claude");
    expect(view.container.querySelector("#model-api-key")).not.toBeNull();
  } finally {
    await view.unmount();
  }
});

it("opens a connection's page with its models, then a model's page, and goes back to each", async () => {
  models.list.mockResolvedValue([
    deepseekEntry,
    { ...deepseekEntry, id: "deepseek-reasoner", label: "DeepSeek Reasoner" },
  ]);
  models.credentials.mockResolvedValue([
    { ...deepseekCredential, modelSettings: { "deepseek-reasoner": { maxTokens: 2048 } } },
  ]);
  const view = await renderSettings();
  try {
    expect(providersSection().textContent).not.toContain("models");
    await openProvider("DeepSeek");
    expect(titles(view.container)).toEqual(["DeepSeek"]);
    const rows = [
      ...view.container.querySelectorAll('[data-testid="model-provider-models"] button'),
    ].map((entry) => entry.textContent);
    // Every served model is listed so its own settings can be opened; customized ones lead.
    expect(rows).toEqual(["DeepSeek Reasoner", "DeepSeek Chat"]);
    await click(buttons(view.container, "DeepSeek Reasoner")[0]);
    expect(titles(view.container)).toEqual(["DeepSeek Reasoner"]);
    expect(labeled(view.container, "Maximum output tokens")?.value).toBe("2048");
    await click(view.container.querySelector('button[aria-label="Back"]'));
    expect(titles(view.container)).toEqual(["DeepSeek"]);
    await click(view.container.querySelector('button[aria-label="Back"]'));
    expect(providerNames()).toEqual(["DeepSeek"]);
  } finally {
    await view.unmount();
  }
});

it("saves a connection opened from Providers without making it the main model", async () => {
  vi.mocked(rpc.me).mockResolvedValue(account("deepseek", "deepseek-chat"));
  models.probeOpenAiCompatible.mockResolvedValue({ models: ["model-a", "model-b"] });
  models.list.mockResolvedValue([deepseekEntry, compatibleEntry]);
  models.credentials.mockResolvedValue([
    deepseekCredential,
    { ...compatibleCredential, isDefault: false },
  ]);
  const view = await renderSettings();
  try {
    const row = [...providersSection().querySelectorAll('[data-testid="provider-row-name"]')]
      .map((entry) => entry.textContent)
      .find((name) => name?.includes("Local"));
    await openProvider(row ?? "");
    await act(async () =>
      vi.waitFor(() => expect(models.probeOpenAiCompatible).toHaveBeenCalled()),
    );
    await act(async () => {
      modelCheckbox(view.container, "model-b").click();
    });
    await click(buttons(view.container, "Save")[0]);
    expect(models.connect).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "openai-compatible",
        credentialId: "cred-compatible",
        enabledModelIds: ["model-b"],
        makeDefault: false,
      }),
    );
  } finally {
    await view.unmount();
  }
});

it("replaces one connection's key and disconnects only that connection", async () => {
  models.credentials.mockResolvedValue([deepseekCredential, workCredential]);
  const view = await renderSettings();
  try {
    await openProvider("DeepSeek (Work)");
    expect(titles(view.container)).toEqual(["DeepSeek (Work)"]);
    await typeInto(keyField(view.container), "sk-fixture-rotated");
    await click(buttons(view.container, "Replace API key")[0]);
    expect(models.connect).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "deepseek",
        apiKey: "sk-fixture-rotated",
        credentialId: "cred-deepseek-work",
      }),
    );

    await confirmDisconnect(view.container);
    expect(models.disconnect).toHaveBeenCalledWith({
      provider: "deepseek",
      credentialId: "cred-deepseek-work",
    });
  } finally {
    await view.unmount();
  }
});

it("keeps another connection's form when an earlier save finishes", async () => {
  models.list.mockResolvedValue([deepseekEntry, openrouterEntry]);
  models.credentials.mockResolvedValue([deepseekCredential]);
  const finishSave = deferred<unknown>();
  models.connect.mockImplementationOnce(() => finishSave.promise);
  const view = await renderSettings();
  try {
    await openPicker("Add fallback");
    await choose("OpenRouter");
    await typeInto(keyField(view.container), "sk-fixture-router");
    await click(buttons(view.container, "Connect API key")[0]);
    // Fields wait for the save, so it cannot overwrite edits made meanwhile.
    expect(keyField(view.container).closest("fieldset")?.disabled).toBe(true);
    // The main model's connection opens while the first key still saves.
    await manage();
    expect(titles(view.container)).toEqual(["DeepSeek"]);
    await act(async () => {
      finishSave.resolve({ ...deepseekCredential, id: "cred-openrouter", provider: "openrouter" });
    });
    expect(titles(view.container)).toEqual(["DeepSeek"]);
    // The finished save's slot picker does not take over.
    expect(pickerOptions()).toEqual([]);
  } finally {
    await view.unmount();
  }
});

it("renames a connection", async () => {
  models.rename.mockResolvedValue({ ok: true });
  models.credentials.mockResolvedValue([deepseekCredential, workCredential]);
  const view = await renderSettings();
  try {
    await openProvider("DeepSeek (Work)");
    const input = await renameField(view.container);
    expect(input.value).toBe("Work");
    await typeInto(input, "Client work");
    await act(async () => {
      input.form?.requestSubmit();
    });
    expect(models.rename).toHaveBeenCalledWith({
      credentialId: "cred-deepseek-work",
      label: "Client work",
    });
  } finally {
    await view.unmount();
  }
});

it("renames once, holds Save meanwhile, then reads the connections again", async () => {
  const renaming = deferred<{ ok: true }>();
  models.rename.mockReturnValue(renaming.promise);
  models.credentials.mockResolvedValue([deepseekCredential, workCredential]);
  const view = await renderSettings();
  try {
    await openProvider("DeepSeek (Work)");
    const input = await renameField(view.container);
    await typeInto(input, "Client work");
    const save = () => input.form?.querySelector<HTMLButtonElement>('button[type="submit"]');
    await act(async () => {
      input.form?.requestSubmit();
      input.form?.requestSubmit();
    });
    expect(models.rename).toHaveBeenCalledTimes(1);
    expect(save()?.disabled).toBe(true);
    expect(save()?.textContent).toBe("Saving…");

    const reads = models.credentials.mock.calls.length;
    models.credentials.mockResolvedValue([
      deepseekCredential,
      { ...workCredential, label: "Client work" },
    ]);
    await act(async () => renaming.resolve({ ok: true }));
    // A saved name closes its field.
    await vi.waitFor(() => expect(input.isConnected).toBe(false));
    expect(models.credentials.mock.calls.length).toBeGreaterThan(reads);
  } finally {
    await view.unmount();
  }
});

it("says why a rename failed and offers Save again", async () => {
  models.rename.mockRejectedValue({ code: "INTERNAL_SERVER_ERROR" });
  models.credentials.mockResolvedValue([deepseekCredential, workCredential]);
  const view = await renderSettings();
  try {
    await openProvider("DeepSeek (Work)");
    const input = await renameField(view.container);
    await typeInto(input, "Client work");
    await act(async () => {
      input.form?.requestSubmit();
    });
    await vi.waitFor(() =>
      expect(vi.mocked(toast.error)).toHaveBeenCalledWith("Could not rename connection"),
    );
    const save = input.form?.querySelector<HTMLButtonElement>('button[type="submit"]');
    expect(save?.disabled).toBe(false);
    expect(save?.textContent).toBe("Save");
  } finally {
    await view.unmount();
  }
});

it("shows what a disconnect left, not a read sent before it", async () => {
  models.credentials.mockResolvedValue([deepseekCredential, workCredential]);
  const queryClient = testQueryClient();
  const first = await renderSettings(true, queryClient);
  await first.unmount();

  // The revisit's background read still lists Work when the disconnect lands.
  let releaseStale: () => void = () => undefined;
  models.credentials
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseStale = () => resolve([deepseekCredential, workCredential]);
        }),
    )
    .mockResolvedValue([deepseekCredential]);
  const view = await renderSettings(true, queryClient);
  try {
    expect(providerNames()).toContain("DeepSeek (Work)");
    await openProvider("DeepSeek (Work)");
    await confirmDisconnect(view.container);
    await act(async () => releaseStale());
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(providerNames()).not.toContain("DeepSeek (Work)");
  } finally {
    await view.unmount();
  }
});

it.each([false, true])(
  "names mixed-auth connections independently (API first: %s)",
  async (apiFirst) => {
    models.list.mockResolvedValue([
      { ...deepseekEntry, auth: "both", subscriptionName: "Example subscription" },
    ]);
    const signedIn = { ...deepseekCredential, authKind: "oauth" };
    const apiKey = { ...deepseekCredential, id: "api-key", authKind: "api_key", isDefault: false };
    models.credentials.mockResolvedValue(apiFirst ? [apiKey, signedIn] : [signedIn, apiKey]);
    i18n.load("de", { "Example subscription": "Example Abonnement" });
    i18n.activate("de");
    const view = await renderSettings();
    try {
      expect(providerNames().sort()).toEqual(["DeepSeek", "Example Abonnement"]);
      for (const name of ["DeepSeek", "Example Abonnement"]) {
        await openProvider(name);
        expect(titles(view.container)).toEqual([name]);
        await click(view.container.querySelector('button[aria-label="Back"]'));
      }
    } finally {
      await view.unmount();
      i18n.activate("en");
    }
  },
);

it("updates subscription group names when the language changes with the same catalog", async () => {
  models.list.mockResolvedValue([
    { ...deepseekEntry, auth: "oauth", subscriptionName: "Example subscription" },
  ]);
  models.credentials.mockResolvedValue([{ ...deepseekCredential, authKind: "oauth" }]);
  i18n.load("en", { "Example subscription": "Example subscription" });
  i18n.load("de", { "Example subscription": "Example Abonnement" });
  const view = await renderSettings();
  try {
    expect(view.container.textContent).toContain("Example subscription");
    await act(async () => {
      i18n.activate("de");
    });
    await view.rerender();
    expect(view.container.textContent).toContain("Example Abonnement");
    expect(view.container.textContent).not.toContain("Example subscription");
  } finally {
    await view.unmount();
    i18n.activate("en");
  }
});

it("counts a sign-in as replaced when another connection opens over it", async () => {
  models.list.mockResolvedValue([
    deepseekEntry,
    {
      provider: "openai-codex",
      providerName: "ChatGPT",
      id: "fixture-model",
      label: "Fixture model",
      auth: "oauth",
      signIn: "device-code",
      oauthLabel: "Sign in with ChatGPT",
    },
  ]);
  models.credentials.mockResolvedValue([deepseekCredential]);
  models.beginOAuth.mockResolvedValue({
    mode: "device-code",
    loginId: "login-1",
    verificationUri: "https://auth.example.test/device",
    userCode: "ABCD-1234",
    expiresInSeconds: 300,
  });
  models.completeOAuth.mockResolvedValue({ status: "pending" });
  models.cancelOAuth.mockResolvedValue({ ok: true });
  const view = await renderSettings();
  try {
    await openPicker("Add fallback");
    await choose("ChatGPT");
    await click(buttons(view.container, "Sign in with ChatGPT")[0]);
    expect(models.beginOAuth).toHaveBeenCalledOnce();
    await manage();
    expect(models.cancelOAuth).toHaveBeenCalledWith({ loginId: "login-1", reason: "replaced" });
  } finally {
    await view.unmount();
  }
});

it("shows localized errorText guidance instead of raw error.message when saving a media model fails", async () => {
  models.credentials.mockResolvedValue([deepseekCredential]);
  models.media.mockResolvedValue({
    image: {
      options: [
        {
          provider: "deepseek",
          connectionLabel: "DeepSeek",
          credentialId: deepseekCredential.id,
          modelId: "image-1",
          label: "Image One",
        },
        {
          provider: "deepseek",
          connectionLabel: "DeepSeek",
          credentialId: deepseekCredential.id,
          modelId: "image-2",
          label: "Image Two",
        },
      ],
      selected: { credentialId: deepseekCredential.id, modelId: "image-1" },
    },
    video: { options: [], selected: null },
  });
  models.setMedia.mockRejectedValueOnce(new TypeError("Failed to fetch"));

  const view = await renderSettings();
  try {
    await click(
      view.container.querySelector('[data-testid="more-models-section"] button[aria-expanded]'),
    );
    const imageSection = await vi.waitFor(() => {
      const section = view.container.querySelector('[data-testid="model-role-image"]');
      expect(section).not.toBeNull();
      return section!;
    });
    await click(imageSection.querySelector('button[aria-label="Change Image model"]'));
    await choose("Image Two");
    await act(flush);

    expect(vi.mocked(toast.error)).toHaveBeenCalledWith("Could not reach the server");
  } finally {
    await view.unmount();
  }
});

it("probes, verifies, and connects a personal local CLI provider without asking for an API key", async () => {
  models.list.mockResolvedValue([
    {
      provider: "antigravity-cli",
      providerName: "Gemini (Antigravity CLI)",
      id: "antigravity-cli",
      label: "Gemini (Antigravity CLI)",
      billing: "Uses your local Antigravity CLI sign-in and Google plan. Rakazo does not pay.",
      auth: "cli",
      authHint: "Gemini plan (local CLI)",
      subscription: true,
      placeholder: true,
      images: true,
      cliSetup: {
        signInCommand: 'agy acp --gemini-dir "$HOME/.rakazo-antigravity" --login',
      },
    },
  ]);
  models.credentials.mockResolvedValue([]);
  models.probeCli
    .mockRejectedValueOnce(new Error("Antigravity is not signed in."))
    .mockResolvedValueOnce({
      models: [
        { id: "gemini-3-pro", label: "Gemini 3 Pro" },
        { id: "gemini-3-flash", label: "Gemini 3 Flash" },
      ],
      defaultModelId: "gemini-3-pro",
    });
  models.connect.mockResolvedValue({
    id: "cred-agy-1",
    provider: "antigravity-cli",
    label: "Gemini (Antigravity CLI)",
    hasKey: false,
    isDefault: true,
    authKind: "cli",
    modelId: "gemini-3-pro",
    enabledModelIds: ["gemini-3-pro", "gemini-3-flash"],
  });

  const view = await renderSettings();
  try {
    await click(buttons(view.container, "Add provider")[0]);
    await choose("Gemini (Antigravity CLI)");
    await act(flush);

    expect(models.probeCli).toHaveBeenCalledWith(
      { provider: "antigravity-cli" },
      { signal: expect.any(AbortSignal) },
    );
    expect(view.container.textContent).toContain("Antigravity is not signed in.");
    expect(view.container.textContent).toContain(
      'agy acp --gemini-dir "$HOME/.rakazo-antigravity" --login',
    );
    expect(view.container.querySelector("#model-api-key")).toBeNull();

    await click(buttons(view.container, "Verify")[0]);
    await act(flush);

    expect(models.probeCli).toHaveBeenCalledTimes(2);
    expect(view.container.textContent).toContain("Gemini 3 Pro");

    await click(buttons(view.container, "Connect")[0]);
    await act(flush);

    expect(models.connect).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "antigravity-cli",
        cli: true,
        modelId: "gemini-3-pro",
        enabledModelIds: ["gemini-3-pro", "gemini-3-flash"],
      }),
    );
  } finally {
    await view.unmount();
  }
});

it("ModelSettingsOverlay opens directly on an initial local CLI provider", async () => {
  models.list.mockResolvedValue([
    {
      provider: "antigravity-cli",
      providerName: "Gemini (Antigravity CLI)",
      id: "antigravity-cli",
      label: "Gemini (Antigravity CLI)",
      billing: "Uses your local Antigravity CLI sign-in and Google plan. Rakazo does not pay.",
      auth: "cli",
      authHint: "Gemini plan (local CLI)",
      subscription: true,
      placeholder: true,
      images: true,
      cliSetup: {
        signInCommand: 'agy acp --gemini-dir "$HOME/.rakazo-antigravity" --login',
      },
    },
  ]);
  models.probeCli.mockRejectedValueOnce(new Error("Antigravity is not signed in."));

  const onClearInitialProvider = vi.fn();
  const view = await renderSettings(
    true,
    testQueryClient(),
    "account",
    "antigravity-cli",
    onClearInitialProvider,
  );
  try {
    await act(flush);
    expect(models.probeCli).toHaveBeenCalledWith(
      { provider: "antigravity-cli" },
      { signal: expect.any(AbortSignal) },
    );
    expect(view.container.textContent).toContain("Connect Gemini (Antigravity CLI)");
    expect(view.container.textContent).toContain(
      'agy acp --gemini-dir "$HOME/.rakazo-antigravity" --login',
    );
    expect(onClearInitialProvider).toHaveBeenCalledOnce();
  } finally {
    await view.unmount();
  }
});

it("opens an initial provider's connection that expired since settings last showed it", async () => {
  models.list.mockResolvedValue([
    {
      provider: "openai-codex",
      providerName: "ChatGPT",
      id: "fixture-model",
      label: "Fixture model",
      billing: "Subscription",
      auth: "oauth",
      signIn: "device-code",
      oauthLabel: "Sign in with ChatGPT",
    },
  ]);
  const work = { id: "work", label: "Work", provider: "openai-codex", authKind: "oauth" };
  const home = { id: "home", label: "Home", provider: "openai-codex", authKind: "oauth" };
  const queryClient = testQueryClient();
  models.credentials.mockResolvedValue([work, home]);
  const earlier = await renderSettings(true, queryClient);
  await act(flush);
  await earlier.unmount();

  models.credentials.mockResolvedValue([work, { ...home, reconnectRequired: true }]);
  const view = await renderSettings(true, queryClient, "account", "openai-codex");
  try {
    await act(flush);
    const page = view.container.querySelector('[data-testid="model-provider-page"]');
    expect(page?.textContent).toContain("Home");
    expect(buttons(view.container, "Sign in again")).toHaveLength(1);
  } finally {
    await view.unmount();
  }
});

it("saves the account response timeout and clears it back to Default", async () => {
  let saved: number | null = null;
  const current = () => ({
    ...account("deepseek", "deepseek-chat"),
    modelResponseTimeoutMinutes: saved,
  });
  vi.mocked(rpc.me).mockImplementation(async () => current());
  vi.mocked(rpc.preferences.update).mockImplementation(async (input) => {
    if (input.modelResponseTimeoutMinutes !== undefined) saved = input.modelResponseTimeoutMinutes;
    return current();
  });
  const view = await renderSettings();
  try {
    const select = () =>
      view.container.querySelector<HTMLButtonElement>(
        'button[role="combobox"][aria-label="Response timeout"]',
      );
    await vi.waitFor(() => expect(select()).not.toBeNull());
    expect(select()?.textContent).toBe("Default");

    await click(select());
    await choose("5 minutes");
    expect(rpc.preferences.update).toHaveBeenCalledWith({ modelResponseTimeoutMinutes: 5 });
    await vi.waitFor(() => expect(select()?.textContent).toBe("5 minutes"));
    await vi.waitFor(() => expect(select()?.disabled).toBe(false));

    await click(select());
    await choose("Default");
    expect(rpc.preferences.update).toHaveBeenLastCalledWith({
      modelResponseTimeoutMinutes: null,
    });
    await vi.waitFor(() => expect(select()?.textContent).toBe("Default"));
  } finally {
    await view.unmount();
  }
});

it("saves a connection's response timeout and names the account's minutes in Default", async () => {
  vi.mocked(rpc.me).mockResolvedValue({
    ...account("deepseek", "deepseek-chat"),
    modelResponseTimeoutMinutes: 10,
  });
  let own: number | undefined;
  models.credentials.mockImplementation(async () => [
    {
      ...deepseekCredential,
      ...(own === undefined ? {} : { responseTimeoutMinutes: own }),
    },
  ]);
  models.saveConnectionTimeout.mockImplementation(
    async (input: { credentialId: string; responseTimeoutMinutes: number | null }) => {
      own = input.responseTimeoutMinutes ?? undefined;
      return { ok: true as const };
    },
  );
  const view = await renderSettings();
  try {
    await manage();
    const select = () =>
      view.container.querySelector<HTMLButtonElement>(
        'button[role="combobox"][aria-label="Response timeout"]',
      );
    await vi.waitFor(() => expect(select()?.textContent).toBe("Default (10 minutes)"));

    await click(select());
    await choose("3 minutes");
    expect(models.saveConnectionTimeout).toHaveBeenCalledWith({
      credentialId: "cred-deepseek",
      responseTimeoutMinutes: 3,
    });
    await vi.waitFor(() => expect(select()?.textContent).toBe("3 minutes"));
    await vi.waitFor(() => expect(select()?.disabled).toBe(false));

    await click(select());
    await choose("Default (10 minutes)");
    expect(models.saveConnectionTimeout).toHaveBeenLastCalledWith({
      credentialId: "cred-deepseek",
      responseTimeoutMinutes: null,
    });
    await vi.waitFor(() => expect(select()?.textContent).toBe("Default (10 minutes)"));
  } finally {
    await view.unmount();
  }
});

it("opens a specific connected credential directly by id even when reconnectRequired is not set", async () => {
  models.list.mockResolvedValue([
    {
      provider: "openai-codex",
      providerName: "ChatGPT",
      id: "fixture-model",
      label: "Fixture model",
      billing: "Subscription",
      auth: "oauth",
      signIn: "device-code",
      oauthLabel: "Sign in with ChatGPT",
    },
  ]);
  const work = { id: "work", label: "Work", provider: "openai-codex", authKind: "oauth" };
  const home = { id: "home", label: "Home", provider: "openai-codex", authKind: "oauth" };
  models.credentials.mockResolvedValue([work, home]);
  const view = await renderSettings(true, testQueryClient(), "account", "home");
  try {
    await act(flush);
    const page = view.container.querySelector('[data-testid="model-provider-page"]');
    expect(page?.textContent).toContain("Home");
    expect(buttons(view.container, "Sign in again")).toHaveLength(1);
  } finally {
    await view.unmount();
  }
});

it.each([
  { setup: { needsModel: false, starterCredits: true }, shown: true },
  { setup: { needsModel: true }, shown: false },
])("shows the account response timeout before a first connection: $shown", async (row) => {
  vi.mocked(rpc.me).mockResolvedValue({
    ...account("deepseek", "deepseek-chat"),
    ...row.setup,
  });
  const view = await renderSettings();
  try {
    await vi.waitFor(() => expect(buttons(view.container, "Connect a model")).toHaveLength(1));
    expect(view.container.querySelector('[data-testid="model-providers"]')).toBeNull();
    expect(view.container.querySelector('[aria-label="Response timeout"]') !== null).toBe(
      row.shown,
    );
  } finally {
    await view.unmount();
  }
});

it("hides the account response timeout in a Space's override view", async () => {
  const accountView = await renderSettings();
  try {
    await vi.waitFor(() =>
      expect(accountView.container.querySelector('[aria-label="Response timeout"]')).not.toBeNull(),
    );
  } finally {
    await accountView.unmount();
  }
  const spaceView = await renderSettings(true, testQueryClient(), "space");
  try {
    await vi.waitFor(() => expect(section("main")).toBeDefined());
    expect(spaceView.container.querySelector('[aria-label="Response timeout"]')).toBeNull();
  } finally {
    await spaceView.unmount();
  }
});
