// @vitest-environment ctrl-dom

import type { MemoryProviderDescriptor, SpaceMemoryConfig } from "@rakazo/contracts";
import { flush } from "@rakazo/core/test-async";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const memory = vi.hoisted(() => ({
  providers: vi.fn(),
  providerConfig: vi.fn(),
  list: vi.fn(),
  budget: vi.fn(),
  connectProvider: vi.fn(),
  updateProvider: vi.fn(),
  setDefaultScope: vi.fn(),
  disconnectProvider: vi.fn(),
}));
vi.mock("../../lib/query/rpc", () => {
  const client = { memory };
  return {
    rpc: client,
    rpcForSpace: () => client,
    createSpaceRpc: () => client,
    selectedSpaceId: () => null,
  };
});
vi.mock("./SharedNotesSettings", () => ({
  SharedNotesSettings: () => null,
  SpaceSharedNotesPage: () => null,
}));

import type { SettingsScope } from "@rakazo/contracts";
import { MemoryProviderSettings } from "./MemorySettingsOverlay";

const providers: MemoryProviderDescriptor[] = [
  {
    id: "notes",
    displayName: "Notes",
    fields: [
      { key: "apiKey", label: "API key", kind: "secret", required: true, minLength: 8 },
      { key: "team", label: "Team", kind: "text", required: false, scopesSecrets: true },
    ],
  },
  {
    id: "journal",
    displayName: "Journal",
    fields: [{ key: "token", label: "Token", kind: "secret", required: true, minLength: 8 }],
  },
];
const connected: SpaceMemoryConfig = {
  provider: "journal",
  settings: {},
  defaultMemoryScope: "isolated",
  updatedAt: "2026-11-01T00:00:00.000Z",
  connectionLabel: "Journal Cloud",
};

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  for (const call of Object.values(memory)) call.mockReset();
  memory.providers.mockResolvedValue(providers);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

/** Lets a read or a save answer, and the screen draw what it answered. */
async function settle() {
  for (let turn = 0; turn < 3; turn += 1) {
    await act(flush);
  }
}

async function render(config: SpaceMemoryConfig | null, scope: SettingsScope = "account") {
  memory.providerConfig.mockResolvedValue(config);
  const onBusyChange = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <MemoryProviderSettings scope={scope} onBusyChange={onBusyChange} />
      </QueryClientProvider>,
    ),
  );
  await settle();
  return { onBusyChange, client };
}

function button(name: string) {
  const found = [...host.querySelectorAll("button")].find(
    (candidate) => candidate.textContent === name,
  );
  if (!found) throw new Error(`No button named ${name}`);
  return found;
}

function input(name: string) {
  const label = [...host.querySelectorAll("label")].find(
    (candidate) => candidate.textContent === name,
  );
  const found = label ? host.querySelector(`#${CSS.escape(label.htmlFor)}`) : null;
  if (!(found instanceof HTMLInputElement)) throw new Error(`No input labelled ${name}`);
  return found;
}

async function click(element: HTMLElement) {
  await act(async () => element.click());
  await settle();
}

/** Disconnect asks first, since the account's provider serves every Space that follows it. */
async function disconnect() {
  await click(button("Disconnect"));
  const dialog = document.querySelector('[role="alertdialog"]');
  expect(dialog?.textContent).toContain("Disconnect your memory provider?");
  const confirm = [...(dialog?.querySelectorAll("button") ?? [])].find(
    (candidate) => candidate.textContent === "Disconnect",
  );
  await click(confirm!);
}

async function type(name: string, value: string) {
  const field = input(name);
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    set?.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("connects the provider picked from the ones the server describes", async () => {
  memory.connectProvider.mockResolvedValue({ ...connected, defaultMemoryScope: "shared" });
  const { onBusyChange } = await render(null);
  await click(button("Connect"));
  const select = host.querySelector<HTMLElement>('[role="combobox"]')!;
  expect(select.textContent).toBe("Notes");
  expect(input("API key")).toBeDefined();

  await act(async () => select.click());
  const options = [...document.querySelectorAll<HTMLElement>('[role="option"]')];
  expect(options.map((option) => option.textContent)).toEqual(["Notes", "Journal"]);
  await act(async () => options[1]?.click());
  expect(() => input("API key")).toThrow();
  await type("Token", "token_12345678");
  await click(button("Advanced"));
  await click(button("Shared"));
  await click(button("Connect"));

  expect(memory.connectProvider.mock.calls[0]?.[0]).toEqual({
    scope: "account",
    provider: "journal",
    settings: {},
    credentials: { token: "token_12345678" },
    defaultMemoryScope: "shared",
  });
  expect(onBusyChange.mock.calls.map(([busy]) => busy)).toContain(true);
  expect(onBusyChange).toHaveBeenLastCalledWith(false);
});

it("shows why a connection failed, and keeps the form", async () => {
  memory.connectProvider.mockRejectedValueOnce(new Error("The key was rejected"));
  memory.connectProvider.mockRejectedValueOnce(new Error(""));
  await render(null);
  await click(button("Connect"));
  await type("API key", "key_12345678");
  await click(button("Connect"));
  expect(host.textContent).toContain("The key was rejected");
  await click(button("Connect"));
  expect(host.textContent).not.toContain("The key was rejected");
  expect(host.textContent).toContain("Could not connect Notes");
  expect(input("API key").value).toBe("key_12345678");
  expect(button("Connect").disabled).toBe(false);
});

it("names a connected provider and saves an edit without its stored secret", async () => {
  const config = { ...connected, provider: "notes", settings: { team: "ops" } };
  memory.updateProvider.mockResolvedValue({ ...config, updatedAt: "2026-11-02T00:00:00.000Z" });
  await render(config);
  expect(host.textContent).toContain("Notes");
  expect(host.textContent).toContain("Journal Cloud");
  expect(host.textContent).toContain("Connected");

  await click(button("Edit"));
  expect(input("API key").placeholder).toBe("Saved");
  expect(input("Team").value).toBe("ops");
  await click(button("Save"));
  expect(memory.updateProvider.mock.calls[0]?.[0]).toEqual({
    scope: "account",
    settings: { team: "ops" },
    credentials: {},
  });
  // Saved, so the form closes.
  expect(() => button("Save")).toThrow();
  expect(button("Edit")).toBeDefined();
});

it("reports a failed edit until it is cancelled", async () => {
  memory.updateProvider.mockRejectedValue(new Error(""));
  await render({ ...connected, provider: "notes" });
  await click(button("Edit"));
  await click(button("Save"));
  expect(host.textContent).toContain("Could not save Notes");
  expect(host.querySelector('[role="alert"]')?.textContent).toBe("Could not save Notes");
  await click(button("Cancel"));
  expect(host.textContent).not.toContain("Could not save Notes");
});

it("changes the default scope and disconnects", async () => {
  memory.setDefaultScope.mockResolvedValue({ ...connected, defaultMemoryScope: "shared" });
  memory.disconnectProvider.mockResolvedValue({ ok: true });
  await render(connected);
  await click(button("Isolated"));
  expect(memory.setDefaultScope).not.toHaveBeenCalled();
  await click(button("Shared"));
  expect(memory.setDefaultScope.mock.calls[0]?.[0]).toEqual({
    scope: "account",
    defaultMemoryScope: "shared",
  });

  await disconnect();
  expect(memory.disconnectProvider).toHaveBeenCalledOnce();
  expect(memory.disconnectProvider.mock.calls[0]?.[0]).toEqual({ scope: "account" });
});

it("announces a failed disconnect and keeps the connection", async () => {
  memory.disconnectProvider.mockRejectedValueOnce(new Error(""));
  await render(connected);
  await disconnect();
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(
    "Could not disconnect memory provider",
  );
  expect(button("Disconnect")).toBeDefined();
});

it("reads the connection and what is remembered again after a change", async () => {
  memory.disconnectProvider.mockResolvedValue(undefined);
  const { client } = await render(connected);
  const invalidated = vi.spyOn(client, "invalidateQueries");
  await disconnect();
  const keys = JSON.stringify(invalidated.mock.calls.map(([filter]) => filter?.queryKey));
  for (const read of ["providerConfig", "list", "budget"])
    expect(keys).toContain(`"memory","${read}"`);
});

it("offers a retry when the providers fail to load, and keeps the connection once they do", async () => {
  memory.providers.mockRejectedValueOnce(new Error("offline"));
  await render(connected);
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
  expect(() => button("Disconnect")).toThrow();
  await click(button("Retry"));
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(button("Edit")).toBeDefined();
});

it("still shows a connection whose provider the server does not describe", async () => {
  memory.providers.mockRejectedValue(Object.assign(new Error("not found"), { code: "NOT_FOUND" }));
  await render({ ...connected, provider: "retired", connectionLabel: undefined });
  expect(host.textContent).toContain("retired");
  expect(() => button("Edit")).toThrow();
  expect(button("Disconnect")).toBeDefined();
});

it("closes the connect form and clears its error when cancelled", async () => {
  memory.connectProvider.mockRejectedValueOnce(new Error("The key was rejected"));
  await render(null);
  await click(button("Connect"));
  await type("API key", "key_12345678");
  await click(button("Connect"));
  expect(host.textContent).toContain("The key was rejected");

  await click(button("Cancel"));
  expect(host.textContent).not.toContain("The key was rejected");
  expect(() => input("API key")).toThrow();
  expect(button("Connect")).toBeDefined();
});

it("opens a Space's own copy on its connect form", async () => {
  await render(null, "space");
  expect(memory.providerConfig.mock.calls[0]?.[0]).toEqual({ scope: "space" });
  expect(host.textContent).not.toContain("Memory provider");
  await type("API key", "key_12345678");
  await click(button("Connect"));
  expect(memory.connectProvider.mock.calls[0]?.[0]).toMatchObject({ scope: "space" });
});

it("leaves disconnecting a Space's own provider to its row", async () => {
  await render(connected, "space");
  expect(button("Edit")).toBeDefined();
  expect(() => button("Disconnect")).toThrow();
});
