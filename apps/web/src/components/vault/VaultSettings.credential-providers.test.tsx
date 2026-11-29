// @vitest-environment jsdom

import type {
  BotSecretMetadata,
  CredentialProvidersStatus,
  ProviderLogin,
  SettingsScope,
} from "@rakazo/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Settings → Vault with a credential provider: each test goes through one of the places
// VaultSettings.tsx shows provider logins.

const vault = vi.hoisted(() => ({
  list: vi.fn(),
  put: vi.fn(),
  remove: vi.fn(),
  reveal: vi.fn(),
  activity: vi.fn(),
  import: vi.fn(),
}));
const bots = vi.hoisted(() => ({
  emailAddresses: vi.fn(async (): Promise<unknown> => null),
  list: vi.fn(),
  listArchived: vi.fn(),
}));
const spaces = vi.hoisted(() => ({ list: vi.fn() }));
const spaceSettings = vi.hoisted(() => ({ overrides: vi.fn() }));
const credentialProviders = vi.hoisted(() => ({
  status: vi.fn(),
  logins: vi.fn(),
  saveLogin: vi.fn(),
  sync: vi.fn(),
}));

vi.mock("../account/ConfirmIdentityDialog", async () => {
  const { useState } = await import("react");
  const { runWithIdentityConfirmation } = await import("@rakazo/contracts");
  return {
    useIdentityConfirmation: () => {
      const [settle, setSettle] = useState<((confirmed: boolean) => void) | null>(null);
      const done = (confirmed: boolean) => {
        settle?.(confirmed);
        setSettle(null);
      };
      return {
        withIdentityConfirmation: <T,>(action: () => Promise<T>) =>
          runWithIdentityConfirmation(
            action,
            () => new Promise<boolean>((resolve) => setSettle(() => resolve)),
          ),
        identityDialog: settle ? (
          <div data-testid="identity-dialog">
            <button type="button" data-testid="identity-confirm" onClick={() => done(true)} />
            <button type="button" data-testid="identity-cancel" onClick={() => done(false)} />
          </div>
        ) : null,
      };
    },
  };
});
vi.mock("../../lib/query/rpc", () => {
  const client = { vault, bots, credentialProviders, spaces, spaceSettings };
  return {
    rpc: client,
    rpcForSpace: () => client,
    createSpaceRpc: () => client,
    selectedSpaceId: () => null,
  };
});
vi.mock("@lingui/react/macro", () => {
  const t = (parts: TemplateStringsArray, ...values: unknown[]) =>
    parts.reduce((text, part, index) => `${text}${index > 0 ? values[index - 1] : ""}${part}`, "");
  return {
    useLingui: () => ({ t, i18n: { locale: "en" } }),
    Trans: ({ children }: { children: ReactNode }) => children,
  };
});

import { VaultSettings } from "./VaultSettings";

const stamp = "2026-09-01T00:00:00.000Z";
const ORIGIN = "http://gateway.example.test:18184";
const TAVOR_ITEM = "a".repeat(26);
const HTTP_ONLY_ITEM = "b".repeat(26);
const fields = [
  { label: "username", hidden: false },
  { label: "password", hidden: true },
];
const status = (): CredentialProvidersStatus => ({
  available: true,
  origins: [ORIGIN],
  connections: [
    {
      id: "conn-a",
      label: "Keyring",
      origin: ORIGIN,
      strict: true,
      paired: true,
      allowed: true,
      createdAt: stamp,
      syncedAt: stamp,
      items: [
        {
          id: TAVOR_ITEM,
          title: "Tavor",
          urls: ["https://tavor.example.test/login", "http://tavor.example.test"],
          fields,
          revision: 1,
        },
        {
          id: HTTP_ONLY_ITEM,
          title: "Plain",
          urls: ["http://plain.example.test"],
          fields,
          revision: 1,
        },
      ],
    },
  ],
});
const login = (change: Partial<ProviderLogin> = {}): ProviderLogin => ({
  name: "tavor",
  title: "Tavor",
  note: "",
  site: "https://tavor.example.test",
  connectionId: "conn-a",
  itemId: TAVOR_ITEM,
  fields,
  fillWithoutAsking: false,
  updatedAt: stamp,
  ...change,
});
const rows: BotSecretMetadata[] = [
  {
    name: "tavor",
    title: "Tavor",
    origin: "https://tavor.example.test",
    auth: { type: "login" },
    note: "",
    createdAt: stamp,
    updatedAt: stamp,
  } as BotSecretMetadata,
  {
    name: "github",
    title: "github.com",
    origin: "https://github.com",
    auth: { type: "login" },
    preview: { username: "octo@example.com" },
    note: "",
    createdAt: stamp,
    updatedAt: stamp,
  } as BotSecretMetadata,
];

let container: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function render(scope: SettingsScope = "account") {
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <VaultSettings scope={scope} />
      </QueryClientProvider>,
    );
  });
  // Provider logins are read once the provider list says providers are available.
  await flush();
  await flush();
}

function find<T extends HTMLElement = HTMLElement>(testId: string): T | null {
  return document.querySelector<T>(`[data-testid="${testId}"]`);
}

async function click(target: string | HTMLElement) {
  const element = typeof target === "string" ? find(target) : target;
  if (!element) throw new Error(`Missing element: ${String(target)}`);
  await act(async () => element.click());
  await flush();
}

function rowNamed(name: string) {
  return document.querySelector<HTMLElement>(
    `[data-testid="vault-credential-row"][data-name="${name}"]`,
  )!;
}

function field(label: string) {
  const labelled = [...document.querySelectorAll("label")].find(
    (item) => item.textContent === label,
  );
  if (!labelled) throw new Error(`Missing field: ${label}`);
  return document.getElementById(labelled.htmlFor) as HTMLInputElement | HTMLSelectElement;
}

async function type(target: HTMLInputElement | HTMLSelectElement, value: string) {
  const prototype =
    target instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(prototype, "value")?.set?.call(target, value);
    target.dispatchEvent(
      new Event(target instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }),
    );
  });
}

/** The labels an app dropdown offers: opened, read, closed again. */
async function optionsOf(trigger: HTMLElement) {
  await act(async () => trigger.click());
  const listbox = [...document.querySelectorAll<HTMLElement>('[role="listbox"]')].at(-1);
  const options = [...(listbox?.querySelectorAll<HTMLElement>('[role="option"]') ?? [])];
  // Choosing the first closes the menu; these lists have one entry.
  await act(async () => options[0]?.click());
  return options.map((option) => option.textContent);
}

function button(name: string) {
  return [...document.querySelectorAll("button")].find((item) => item.textContent === name)!;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vault.list.mockReset().mockResolvedValue(rows);
  vault.put.mockReset();
  vault.remove.mockReset().mockResolvedValue({ ok: true });
  vault.reveal.mockReset();
  vault.activity.mockReset().mockResolvedValue([]);
  credentialProviders.status.mockReset().mockImplementation(async () => status());
  credentialProviders.logins.mockReset().mockResolvedValue([login()]);
  credentialProviders.saveLogin.mockReset();
  credentialProviders.sync.mockReset();
  bots.list.mockReset().mockResolvedValue([]);
  bots.listArchived.mockReset().mockResolvedValue([]);
  spaces.list.mockReset().mockResolvedValue({ spaces: [] });
  spaceSettings.overrides.mockReset().mockResolvedValue([]);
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

describe("VaultSettings with a credential provider", () => {
  it("shows the credential providers in the account's vault, not a Space's", async () => {
    await render("account");
    expect(find("credential-providers")?.textContent).toContain("Keyring");
    await act(async () => root.unmount());
    root = createRoot(container);
    await render("space");
    expect(find("vault-card")).not.toBeNull();
    expect(find("credential-providers")).toBeNull();
  });

  it("says which provider a login fills from in the list", async () => {
    await render();
    expect(rowNamed("tavor").textContent).toContain("Login from Keyring");
    expect(rowNamed("github").textContent).not.toContain("Login from");
    expect(credentialProviders.logins).toHaveBeenCalledWith({ scope: "account" });
  });

  it("opens a provider login on its own page, with no Show and no values", async () => {
    await render();
    await click(rowNamed("tavor"));
    expect(find("vault-item-detail")).toBeNull();
    expect(find("vault-provider-login")?.textContent).toContain("Login from Keyring");
    expect(find("vault-item-show")).toBeNull();
    const shown = [...document.querySelectorAll('[data-testid="vault-provider-field"]')].map(
      (row) => row.textContent,
    );
    expect(shown).toEqual(["usernameVisible to the bot", "passwordHidden from the bot"]);
    expect(vault.reveal).not.toHaveBeenCalled();
    await click("settings-back");
    expect(find("vault-card")).not.toBeNull();
  });

  it("reads no provider logins where the deployment names no provider", async () => {
    credentialProviders.status.mockImplementation(async () => ({
      available: false,
      origins: [],
      connections: [],
    }));
    await render();
    expect(credentialProviders.logins).not.toHaveBeenCalled();
    await click(rowNamed("github"));
    expect(find("vault-item-detail")).not.toBeNull();
  });

  it("opens no login with Show while provider logins are still being read", async () => {
    let answer!: (logins: ProviderLogin[]) => void;
    credentialProviders.logins.mockReturnValueOnce(
      new Promise<ProviderLogin[]>((resolve) => {
        answer = resolve;
      }),
    );
    await render();
    await click(rowNamed("tavor"));
    expect(find("vault-item-detail")).toBeNull();
    expect(find("vault-item-show")).toBeNull();
    expect(find("vault-provider-pending")?.textContent).toContain("Loading…");
    await act(async () => answer([login()]));
    await flush();
    expect(find("vault-provider-login")).not.toBeNull();
  });

  it("opens no login with Show when provider logins can't be read, and offers to try again", async () => {
    credentialProviders.logins.mockRejectedValueOnce(new Error("offline"));
    await render();
    await click(rowNamed("github"));
    expect(find("vault-item-detail")).toBeNull();
    expect(find("vault-item-show")).toBeNull();
    expect(find("vault-provider-pending")?.textContent).toContain("Could not load credentials.");
    expect(vault.reveal).not.toHaveBeenCalled();
    await click(button("Try again"));
    expect(find("vault-provider-pending")).toBeNull();
    expect(find("vault-item-detail")).not.toBeNull();
  });

  it("keeps a typed login on its usual page", async () => {
    await render();
    await click(rowNamed("github"));
    expect(find("vault-item-detail")).not.toBeNull();
    expect(find("vault-provider-login")).toBeNull();
  });

  it("turns Fill without asking on only after the person confirms it's them", async () => {
    credentialProviders.saveLogin
      .mockRejectedValueOnce(
        Object.assign(new Error("Confirm it's you"), { code: "IDENTITY_CONFIRMATION_REQUIRED" }),
      )
      .mockResolvedValueOnce(login({ fillWithoutAsking: true }));
    await render();
    await click(rowNamed("tavor"));
    const toggle = find("vault-provider-fill-without-asking")!;
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    await click(toggle);
    expect(find("identity-dialog")).not.toBeNull();
    await click("identity-confirm");
    expect(credentialProviders.saveLogin).toHaveBeenCalledTimes(2);
    expect(credentialProviders.saveLogin).toHaveBeenLastCalledWith({
      scope: "account",
      name: "tavor",
      fillWithoutAsking: true,
    });
    expect(find("vault-provider-fill-without-asking")?.getAttribute("aria-checked")).toBe("true");
  });

  it("shows why Fill without asking was refused", async () => {
    credentialProviders.saveLogin.mockRejectedValueOnce(new Error("Make a bot a login bot first."));
    await render();
    await click(rowNamed("tavor"));
    await click("vault-provider-fill-without-asking");
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(
      "Make a bot a login bot first.",
    );
    expect(find("vault-provider-fill-without-asking")?.getAttribute("aria-checked")).toBe("false");
  });

  it("renames a provider login without touching what it fills", async () => {
    credentialProviders.saveLogin.mockResolvedValueOnce(login({ title: "Tavor work" }));
    await render();
    await click(rowNamed("tavor"));
    await click("vault-item-edit");
    await type(field("Name") as HTMLInputElement, "Tavor work");
    const reads = vault.list.mock.calls.length;
    await click("vault-provider-login-save");
    expect(credentialProviders.saveLogin).toHaveBeenCalledWith({
      scope: "account",
      name: "tavor",
      title: "Tavor work",
      note: "",
    });
    expect(vault.put).not.toHaveBeenCalled();
    expect(vault.list.mock.calls.length).toBeGreaterThan(reads);
    expect(find("vault-provider-login")?.textContent).toContain("Tavor work");
  });

  it("removes a provider login like any other item", async () => {
    await render();
    await click(rowNamed("tavor"));
    await click("vault-item-remove");
    await click("vault-item-remove-confirm");
    expect(vault.remove).toHaveBeenCalledWith({ scope: "account", name: "tavor" });
    expect(find("vault-provider-login")).toBeNull();
  });

  it("adds a login from one of a provider's items and its HTTPS site", async () => {
    credentialProviders.saveLogin.mockResolvedValueOnce(login({ name: "tavor-2" }));
    await render();
    await click("vault-new");
    const item = find("vault-new-provider-login");
    expect(item?.textContent).toBe("Login from Keyring");
    await click(item!);
    expect(find("vault-provider-login-new")?.textContent).toContain("Login from Keyring");
    // An item with no HTTPS site can't be offered.
    expect(await optionsOf(field("Item"))).toEqual(["Tavor"]);
    // One site, so the dropdown shows it and is disabled.
    expect(field("Site").textContent).toContain("https://tavor.example.test");
    await click(button("Add a note"));
    await type(field("When to use") as HTMLInputElement, "Work account");
    const reads = vault.list.mock.calls.length;
    await click("vault-provider-login-create");
    expect(credentialProviders.saveLogin).toHaveBeenCalledWith({
      scope: "account",
      connectionId: "conn-a",
      itemId: TAVOR_ITEM,
      site: "https://tavor.example.test",
      // An empty name saves the item's title, which the field shows.
      title: "Tavor",
      note: "Work account",
    });
    expect(vault.list.mock.calls.length).toBeGreaterThan(reads);
    expect(find("vault-provider-login-new")).toBeNull();
    expect(find("vault-card")).not.toBeNull();
  });

  it("offers no provider login where none is paired", async () => {
    credentialProviders.status.mockImplementation(async () => ({
      ...status(),
      connections: status().connections.map((entry) => ({ ...entry, paired: false })),
    }));
    await render();
    await click("vault-new");
    expect(find("vault-new-login")).not.toBeNull();
    expect(find("vault-new-provider-login")).toBeNull();
  });

  it("refreshes a provider's items when it has none to offer yet", async () => {
    credentialProviders.status.mockImplementation(async () => ({
      ...status(),
      connections: status().connections.map((entry) => ({ ...entry, items: [] })),
    }));
    credentialProviders.sync.mockResolvedValueOnce(status().connections[0]);
    await render();
    await click("vault-new");
    await click("vault-new-provider-login");
    expect(find("vault-provider-login-new")?.textContent).toContain("No items yet.");
    expect(find<HTMLButtonElement>("vault-provider-login-create")?.disabled).toBe(true);
    await click("vault-provider-refresh");
    expect(credentialProviders.sync).toHaveBeenCalledWith({ connectionId: "conn-a" });
    expect(find("vault-provider-item")).not.toBeNull();
  });
});
