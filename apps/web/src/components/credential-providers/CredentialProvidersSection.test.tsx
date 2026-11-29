// @vitest-environment jsdom

import type { CredentialProviderConnection, CredentialProvidersStatus } from "@rakazo/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const credentialProviders = vi.hoisted(() => ({
  status: vi.fn(),
  connect: vi.fn(),
  createPairing: vi.fn(),
  sync: vi.fn(),
  setStrict: vi.fn(),
  disconnect: vi.fn(),
}));
const writeText = vi.hoisted(() => vi.fn(async (_text: string) => undefined));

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
  const client = { credentialProviders };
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
  return { useLingui: () => ({ t }), Trans: ({ children }: { children: ReactNode }) => children };
});
vi.mock("../../lib/copy-text", () => ({
  useCopyText: () => [false, (text: string) => writeText(text)],
}));

import { CredentialProvidersSection } from "./CredentialProvidersSection";

const ORIGIN = "http://gateway.example.test:18184";
const OTHER = "http://gateway-2.example.test:18184";
const PAIRING = "ecp1.conn-b.user-1.FAKE-PAIRING-KEY-SENTINEL";
const connection = (change: Partial<CredentialProviderConnection> = {}) => ({
  id: "conn-a",
  label: "Keyring",
  origin: ORIGIN,
  strict: true,
  paired: true,
  allowed: true,
  createdAt: "2026-09-01T00:00:00.000Z",
  syncedAt: null,
  items: [],
  ...change,
});
let current: CredentialProvidersStatus;

let container: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function render(scope: "account" | "space" = "account") {
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <CredentialProvidersSection scope={scope} />
      </QueryClientProvider>,
    );
  });
  await flush();
}

function find<T extends HTMLElement = HTMLElement>(testId: string, within: ParentNode = document) {
  return within.querySelector<T>(`[data-testid="${testId}"]`);
}

function card(id: string) {
  return document.querySelector<HTMLElement>(
    `[data-testid="credential-provider"][data-connection="${id}"]`,
  )!;
}

async function click(target: string | HTMLElement | null) {
  const element = typeof target === "string" ? find(target) : target;
  if (!element) throw new Error(`Missing element: ${String(target)}`);
  await act(async () => element.click());
  await flush();
}

function button(name: string) {
  return [...document.querySelectorAll("button")].find((item) => item.textContent === name)!;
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

const confirmationRequired = () =>
  Object.assign(new Error("Confirm it's you"), { code: "IDENTITY_CONFIRMATION_REQUIRED" });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  current = {
    available: true,
    origins: [ORIGIN, OTHER],
    connections: [
      connection(),
      connection({ id: "conn-b", label: "Spare", origin: OTHER, paired: false }),
    ],
  };
  credentialProviders.status.mockReset().mockImplementation(async () => current);
  for (const name of ["connect", "createPairing", "sync", "setStrict", "disconnect"] as const)
    credentialProviders[name].mockReset();
  writeText.mockClear();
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

describe("CredentialProvidersSection", () => {
  it("is hidden where the deployment names no provider, and in a Space's vault", async () => {
    current = { available: false, origins: [], connections: [] };
    await render();
    expect(find("credential-providers")).toBeNull();
    current = { ...current, available: true, origins: [ORIGIN] };
    await act(async () => root.unmount());
    root = createRoot(container);
    queryClient.clear();
    await render("space");
    expect(find("credential-providers")).toBeNull();
  });

  it("lists each connection with whether it is connected", async () => {
    current.connections[0] = connection({ syncedAt: new Date().toISOString() });
    current.connections.push(connection({ id: "conn-c", label: "Gone", allowed: false }));
    current.origins = [ORIGIN, OTHER];
    await render();
    const state = (id: string) => find("credential-provider-state", card(id))?.textContent;
    expect(state("conn-a")).toBe("Connected · Last synced just now");
    expect(state("conn-b")).toBe("Not connected");
    expect(state("conn-c")).toBe("Not available here");
    expect(find("credential-provider-pair", card("conn-b"))).not.toBeNull();
    expect(find("credential-provider-pair", card("conn-a"))).toBeNull();
    // Two connections at most.
    expect(find("credential-provider-add")).toBeNull();
  });

  it("connects a provider at one of the allowed addresses", async () => {
    current.connections = [];
    const added = connection({ id: "conn-n", label: "Home vault", origin: OTHER, paired: false });
    credentialProviders.connect.mockResolvedValueOnce(added);
    await render();
    await click("credential-provider-add");
    const form = find("credential-provider-connect")!;
    await type(form.querySelector<HTMLInputElement>('input[aria-label="Name"]')!, " Home vault ");
    await act(async () => form.querySelector<HTMLElement>('[aria-label="Address"]')!.click());
    await act(async () =>
      [...document.querySelectorAll<HTMLElement>('[role="option"]')]
        .find((option) => option.textContent === OTHER)!
        .click(),
    );
    await click("credential-provider-connect-save");
    expect(credentialProviders.connect).toHaveBeenCalledWith({
      label: "Home vault",
      origin: OTHER,
    });
    expect(find("credential-provider-connect")).toBeNull();
    expect(card("conn-n").textContent).toContain("Not connected");
  });

  it("shows the pairing string once, after the person confirms it's them", async () => {
    credentialProviders.createPairing
      .mockRejectedValueOnce(confirmationRequired())
      .mockResolvedValueOnce({ pairing: PAIRING });
    await render();
    await click(find("credential-provider-pair", card("conn-b")));
    expect(find("identity-dialog")).not.toBeNull();
    await click("identity-confirm");
    expect(credentialProviders.createPairing).toHaveBeenCalledTimes(2);
    expect(credentialProviders.createPairing).toHaveBeenLastCalledWith({ connectionId: "conn-b" });
    const shown = find("credential-provider-pairing", card("conn-b"))!;
    expect(find("credential-provider-pairing-text", shown)?.textContent).toBe(PAIRING);
    expect(shown.textContent).toContain("Paste this into your provider's pairing command.");
    expect(shown.textContent).not.toMatch(/sudo/);
    expect(shown.textContent).not.toContain("Done clears");
    await click(shown.querySelector<HTMLElement>('button[aria-label="Copy"]'));
    expect(writeText).toHaveBeenCalledWith(PAIRING);
    expect(shown.textContent).toContain("Done clears what you copied from the clipboard.");
    // The string is never kept where another screen could read it back.
    expect(
      JSON.stringify(
        queryClient
          .getQueryCache()
          .getAll()
          .map((query) => query.state.data),
      ),
    ).not.toContain("SENTINEL");
    const clipboard = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: clipboard },
      configurable: true,
    });
    await click(button("Done"));
    expect(find("credential-provider-pairing")).toBeNull();
    expect(document.body.textContent).not.toContain("SENTINEL");
    // The copy made here does not stay on the clipboard.
    expect(clipboard).toHaveBeenCalledWith("");
  });

  it("shows no pairing string when the person doesn't confirm", async () => {
    credentialProviders.createPairing.mockRejectedValueOnce(confirmationRequired());
    await render();
    await click(find("credential-provider-pair", card("conn-b")));
    await click("identity-cancel");
    expect(credentialProviders.createPairing).toHaveBeenCalledTimes(1);
    expect(find("credential-provider-pairing")).toBeNull();
    expect(document.querySelector('[role="alert"]')).toBeNull();
  });

  it("waits for the provider until its items are read, then refreshes them", async () => {
    const synced = connection({ syncedAt: new Date().toISOString() });
    credentialProviders.sync.mockResolvedValueOnce(synced);
    await render();
    expect(find("credential-provider-state", card("conn-a"))?.textContent).toBe(
      "Waiting for your provider",
    );
    await click(find("credential-provider-refresh", card("conn-a")));
    expect(credentialProviders.sync).toHaveBeenCalledWith({ connectionId: "conn-a" });
    expect(find("credential-provider-state", card("conn-a"))?.textContent).toBe(
      "Connected · Last synced just now",
    );
  });

  it("says the provider hasn't paired when a never-read provider doesn't answer", async () => {
    credentialProviders.sync.mockRejectedValueOnce(
      Object.assign(new Error("The provider didn't answer. Check that it is running and paired."), {
        code: "BAD_GATEWAY",
      }),
    );
    await render();
    await click(find("credential-provider-refresh", card("conn-a")));
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(
      "Your provider hasn't paired yet. Run the pairing command, then try again.",
    );
  });

  it("says when the provider didn't answer", async () => {
    credentialProviders.sync.mockRejectedValueOnce(
      new Error("The provider didn't answer. Check that it is running and paired."),
    );
    await render();
    await click(find("credential-provider-refresh", card("conn-a")));
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(
      "The provider didn't answer. Check that it is running and paired.",
    );
  });

  it("asks the person to confirm it's them only to turn strict fills off", async () => {
    credentialProviders.setStrict
      .mockRejectedValueOnce(confirmationRequired())
      .mockResolvedValueOnce(connection({ strict: false }))
      .mockResolvedValueOnce(connection({ strict: true }));
    await render();
    const strict = () => find("credential-provider-strict", card("conn-a"))!;
    expect(strict().getAttribute("aria-checked")).toBe("true");
    await click(strict());
    await click("identity-confirm");
    expect(credentialProviders.setStrict).toHaveBeenLastCalledWith({
      connectionId: "conn-a",
      strict: false,
    });
    expect(strict().getAttribute("aria-checked")).toBe("false");
    await click(strict());
    expect(find("identity-dialog")).toBeNull();
    expect(credentialProviders.setStrict).toHaveBeenCalledTimes(3);
    expect(strict().getAttribute("aria-checked")).toBe("true");
  });

  it("disconnects after a confirmation that mentions the provider's unpair command", async () => {
    credentialProviders.disconnect.mockResolvedValueOnce({ ok: true });
    await render();
    await click(find("credential-provider-more", card("conn-a")));
    current = { ...current, connections: current.connections.slice(1) };
    await click("credential-provider-disconnect");
    expect(document.body.textContent).toContain("Disconnect Keyring?");
    expect(document.body.textContent).toContain("Also run your provider's unpair command.");
    expect(credentialProviders.disconnect).not.toHaveBeenCalled();
    await click(button("Disconnect"));
    expect(credentialProviders.disconnect).toHaveBeenCalledWith({ connectionId: "conn-a" });
    expect(document.querySelector('[data-connection="conn-a"]')).toBeNull();
  });
});
