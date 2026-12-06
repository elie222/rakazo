// @vitest-environment jsdom
import { i18n } from "@lingui/core";
import type {
  BotSecretMetadata,
  CredentialProvidersStatus,
  ProviderSaveView,
} from "@rakazo/contracts";
import { flush } from "@rakazo/core/test-async";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VaultSettings } from "../vault/VaultSettings";

// Settings → Vault sending a new login to a provider instead of saving it.

const vault = vi.hoisted(() => ({
  list: vi.fn(),
  put: vi.fn(),
  remove: vi.fn(),
  reveal: vi.fn(),
  activity: vi.fn(),
  import: vi.fn(),
  bots: vi.fn(),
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
  saveTargets: vi.fn(),
  saves: vi.fn(),
  requestSave: vi.fn(),
  saveStatus: vi.fn(),
}));

vi.mock("../../lib/query/rpc", () => {
  const client = { vault, bots, credentialProviders, spaces, spaceSettings };
  return {
    rpc: client,
    rpcForSpace: () => client,
    createSpaceRpc: () => client,
    selectedSpaceId: () => null,
  };
});
// The dialog itself is tested on its own; here it is a pair of buttons that settle it.
vi.mock("../account/ConfirmIdentityDialog", async () => {
  const { useState } = await import("react");
  const { runWithIdentityConfirmation } = await import("@rakazo/contracts");
  const { deferred } = await import("@rakazo/core/test-async");
  return {
    useIdentityConfirmation: () => {
      const [asked, setAsked] = useState<ReturnType<typeof deferred<boolean>> | null>(null);
      const done = (confirmed: boolean) => {
        asked?.resolve(confirmed);
        setAsked(null);
      };
      return {
        withIdentityConfirmation: <T,>(action: () => Promise<T>) =>
          runWithIdentityConfirmation(action, () => {
            const ask = deferred<boolean>();
            setAsked(ask);
            return ask.promise;
          }),
        identityDialog: asked ? (
          <div data-testid="identity-dialog">
            <button type="button" data-testid="identity-confirm" onClick={() => done(true)} />
            <button type="button" data-testid="identity-cancel" onClick={() => done(false)} />
          </div>
        ) : null,
      };
    },
  };
});
const t = vi.hoisted(
  () =>
    (parts: TemplateStringsArray, ...values: unknown[]) =>
      parts.reduce(
        (text, part, index) => `${text}${index > 0 ? values[index - 1] : ""}${part}`,
        "",
      ),
);
vi.mock("@lingui/core/macro", () => ({
  t,
  ph: (value: Record<string, unknown>) => Object.values(value)[0],
}));
vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({ t, i18n: { locale: "en" } }),
  Trans: ({ children }: { children: ReactNode }) => children,
}));

const stamp = "2026-09-01T00:00:00.000Z";
const status = (): CredentialProvidersStatus => ({
  available: true,
  origins: ["http://gateway.example.test:8080"],
  connections: [
    {
      id: "conn-a",
      label: "Example provider",
      origin: "http://gateway.example.test:8080",
      paired: true,
      allowed: true,
      createdAt: stamp,
      syncedAt: stamp,
      items: [],
    },
  ],
});
const typed = {
  name: "example-mail",
  title: "mail.example.test",
  origin: "https://mail.example.test",
  auth: { type: "login" },
  preview: { username: "alex@example.test" },
  note: "",
  createdAt: stamp,
  updatedAt: stamp,
} as BotSecretMetadata;
const pending = (change: Partial<ProviderSaveView> = {}): ProviderSaveView => ({
  requestId: "r".repeat(22),
  connectionId: "conn-a",
  title: "example.test",
  site: "https://example.test",
  state: "pending",
  code: "ab3k7qzp",
  expiresAt: "2026-09-01T00:15:00.000Z",
  login: null,
  ...change,
});

let container: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;
const settle = () => act(flush);

async function render() {
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <VaultSettings scope="account" />
      </QueryClientProvider>,
    );
  });
  await settle();
  await settle();
}

const find = (testId: string) => document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);

async function click(target: string | HTMLElement) {
  const element = typeof target === "string" ? find(target) : target;
  if (!element) throw new Error(`Missing element: ${String(target)}`);
  await act(async () => element.click());
  await settle();
}

/** Picks an option of an app dropdown by its label. */
async function choose(trigger: HTMLElement, label: string) {
  await act(async () => trigger.click());
  const listbox = [...document.querySelectorAll<HTMLElement>('[role="listbox"]')].at(-1);
  const option = [...(listbox?.querySelectorAll<HTMLElement>('[role="option"]') ?? [])].find(
    (entry) => entry.textContent === label,
  );
  if (!option) throw new Error(`Missing option: ${label}`);
  await act(async () => option.click());
  await settle();
}

async function type(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

/** The lines under the save page's title that name its site. */
const siteLines = () =>
  [...(find("vault-save-page")?.querySelectorAll("p") ?? [])]
    .map((line) => line.textContent)
    .filter((text) => text === "example.test");

const labelled = (label: string) =>
  document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  i18n.load("en", {});
  i18n.activate("en");
  vault.list.mockReset().mockResolvedValue([typed]);
  vault.put.mockReset();
  vault.activity.mockReset().mockResolvedValue([]);
  vault.bots.mockReset().mockResolvedValue([]);
  credentialProviders.status.mockReset().mockImplementation(async () => status());
  credentialProviders.logins.mockReset().mockResolvedValue([]);
  credentialProviders.saveTargets.mockReset().mockResolvedValue({
    providers: [{ connectionId: "conn-a", label: "Example provider" }],
    bots: [{ botId: "bot-1", name: "Example bot" }],
  });
  credentialProviders.saves.mockReset().mockResolvedValue([]);
  credentialProviders.requestSave.mockReset().mockResolvedValue(pending());
  credentialProviders.saveStatus.mockReset().mockResolvedValue(pending());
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

describe("saving a login to a provider", () => {
  it("lets other sites typed for the vault no longer block a send to the provider", async () => {
    await render();
    await click("vault-new");
    await click("vault-new-login");
    await type(find("vault-editor-site") as HTMLInputElement, "https://example.test");
    await type(labelled("Username")!, "alex@example.test");
    await type(labelled("Password")!, "CANARY-web-0002");
    const addSites = [...document.querySelectorAll("button")].find(
      (button) => button.textContent === "Add other sites",
    );
    await click(addSites!);
    const alsoOn = [...document.querySelectorAll("label")].find(
      (label) => label.textContent === "Also on",
    );
    await type(document.getElementById(alsoOn!.htmlFor) as HTMLInputElement, "not a site");
    expect(find("vault-editor-save")?.hasAttribute("disabled")).toBe(true);
    await choose(find("vault-save-in-select")!, "Example provider");
    expect(find("vault-editor-save")?.hasAttribute("disabled")).toBe(false);
  });

  it("sends a new login to the provider and waits for its approval", async () => {
    await render();
    await click("vault-new");
    await click("vault-new-login");
    await choose(find("vault-save-in-select")!, "Example provider");
    await choose(find("vault-save-bot")!, "Example bot");
    await type(find("vault-editor-site") as HTMLInputElement, "https://example.test");
    await type(labelled("Username")!, "alex@example.test");
    await type(labelled("Password")!, "CANARY-web-0001");
    expect(find("vault-editor-save")?.textContent).toBe("Send to Example provider");
    credentialProviders.requestSave.mockRejectedValueOnce(
      Object.assign(new Error("Confirm it's you"), { code: "IDENTITY_CONFIRMATION_REQUIRED" }),
    );
    await click("vault-editor-save");
    // Sending asks the person to confirm it's them, on the form they sent it from.
    await click("identity-confirm");
    expect(credentialProviders.requestSave).toHaveBeenCalledTimes(2);
    expect(vault.put).not.toHaveBeenCalled();
    expect(credentialProviders.requestSave).toHaveBeenCalledWith({
      scope: "account",
      connectionId: "conn-a",
      bot: "bot-1",
      site: "https://example.test",
      fields: [
        { label: "Username", value: "alex@example.test", hidden: false },
        { label: "Password", value: "CANARY-web-0001", hidden: true },
      ],
    });
    expect(find("vault-save-page")?.dataset.state).toBe("pending");
    expect(find("vault-save-code")?.textContent).toBe("Request ab3k7qzp");
    // Without a title typed the title is the site's host, so it isn't repeated under it.
    expect(siteLines()).toEqual([]);
  });

  it("keeps what was typed when a send isn't confirmed or fails", async () => {
    await render();
    await click("vault-new");
    await click("vault-new-login");
    await choose(find("vault-save-in-select")!, "Example provider");
    await type(find("vault-editor-site") as HTMLInputElement, "https://example.test");
    await type(labelled("Username")!, "alex@example.test");
    await type(labelled("Password")!, "CANARY-web-0001");
    credentialProviders.requestSave.mockRejectedValueOnce(
      Object.assign(new Error("Confirm it's you"), { code: "IDENTITY_CONFIRMATION_REQUIRED" }),
    );
    await click("vault-editor-save");
    // Closing the confirmation is a choice: no error, and the login is still there to send.
    await click("identity-cancel");
    expect(credentialProviders.requestSave).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(labelled("Username")?.value).toBe("alex@example.test");
    expect(labelled("Password")?.value).toBe("CANARY-web-0001");
    credentialProviders.requestSave.mockRejectedValueOnce(new Error("Gateway unreachable"));
    await click("vault-editor-save");
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
    expect(labelled("Username")?.value).toBe("alex@example.test");
    expect(labelled("Password")?.value).toBe("CANARY-web-0001");
    expect(find("vault-save-page")).toBeNull();
  });

  it("offers only the vault when no provider saves", async () => {
    credentialProviders.saveTargets.mockResolvedValue({ providers: [], bots: [] });
    await render();
    await click("vault-new");
    await click("vault-new-login");
    expect(find("vault-save-in")).toBeNull();
    expect(find("vault-editor-save")?.textContent).toBe("Save");
  });

  it("opens the login the provider lists once the save is approved", async () => {
    credentialProviders.saves.mockResolvedValue([pending()]);
    credentialProviders.saveStatus.mockResolvedValue(
      pending({ state: "saved", code: null, expiresAt: null, login: "example-mail" }),
    );
    await render();
    await click("vault-waiting-save");
    await settle();
    expect(find("vault-save-page")?.textContent).toContain("Saved to Example provider.");
    await click("vault-save-open");
    expect(find("vault-save-page")).toBeNull();
    expect(
      document.querySelector('[data-testid="vault-item-detail"], [data-name="example-mail"]'),
    ).not.toBeNull();
  });

  it("shows a save still waiting above the vault's items", async () => {
    credentialProviders.saves.mockResolvedValue([pending({ title: "Example site" })]);
    credentialProviders.saveStatus.mockResolvedValue(pending({ title: "Example site" }));
    await render();
    expect(find("vault-waiting-save")?.textContent).toContain("Example site");
    expect(find("vault-waiting-save")?.textContent).toContain(
      "Waiting for approval in Example provider",
    );
    await click("vault-waiting-save");
    expect(find("vault-save-page")).not.toBeNull();
    expect(siteLines()).toEqual(["example.test"]);
  });
});
