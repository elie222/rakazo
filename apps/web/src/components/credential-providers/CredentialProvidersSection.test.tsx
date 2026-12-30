// @vitest-environment ctrl-dom

import type { CredentialProviderConnection, CredentialProvidersStatus } from "@rakazo/contracts";
import type { Deferred } from "@rakazo/core/test-async";
import { flush } from "@rakazo/core/test-async";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const credentialProviders = vi.hoisted(() => ({
  status: vi.fn(),
  connect: vi.fn(),
  createPairing: vi.fn(),
  sync: vi.fn(),
  disconnect: vi.fn(),
}));
const writeText = vi.hoisted(() => vi.fn(async (_text: string) => undefined));

vi.mock("../account/ConfirmIdentityDialog", async () => {
  const { useState } = await import("react");
  const { runWithIdentityConfirmation } = await import("@rakazo/contracts");
  const { deferred } = await import("@rakazo/core/test-async");
  return {
    useIdentityConfirmation: () => {
      const [asking, setAsking] = useState<Deferred<boolean> | null>(null);
      const done = (confirmed: boolean) => {
        asking?.resolve(confirmed);
        setAsking(null);
      };
      return {
        withIdentityConfirmation: <T,>(action: () => Promise<T>) =>
          runWithIdentityConfirmation(action, () => {
            const answer = deferred<boolean>();
            setAsking(answer);
            return answer.promise;
          }),
        identityDialog: asking ? (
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
  const client = { credentialProviders, vault: { list: vi.fn() } };
  return {
    rpc: client,
    rpcForSpace: () => client,
    createSpaceRpc: () => client,
    selectedSpaceId: () => null,
  };
});
vi.mock("../../lib/copy-text", () => ({
  useCopyText: () => [false, (text: string) => writeText(text)],
}));

import { CredentialProvidersSection } from "./CredentialProvidersSection";

const ORIGIN = "http://gateway.example.test:8080";
const OTHER = "http://gateway-2.example.test:8080";
const PAIRING = "ecp1.conn-b.user-1.FAKE-PAIRING-KEY-SENTINEL";
const connection = (change: Partial<CredentialProviderConnection> = {}) => ({
  id: "conn-a",
  label: "Keyring",
  origin: ORIGIN,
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

const settle = () => act(flush);

async function render(scope: "account" | "space" = "account") {
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <CredentialProvidersSection scope={scope} />
      </QueryClientProvider>,
    );
  });
  await settle();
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
  await settle();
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
  for (const name of ["connect", "createPairing", "sync", "disconnect"] as const)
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
  it("keeps a token out of gateway labels and out of the cache after identity confirmation", async () => {
    current = {
      available: true,
      origins: [ORIGIN],
      connections: [],
      tokenProviders: [{ id: "vault", label: "Work" }],
    };
    credentialProviders.connect
      .mockRejectedValueOnce(confirmationRequired())
      .mockResolvedValueOnce(connection({ origin: "vault", tokenAuth: true }));
    await render();
    await click("credential-provider-add");
    const form = find("credential-provider-connect")!;
    const field = () => form.querySelector<HTMLInputElement>("input[placeholder]")!;
    const choose = async (label: string) => {
      await click(form.querySelector<HTMLElement>('[aria-label="Provider"]'));
      await click(
        [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
          (option) => option.textContent === label,
        )!,
      );
    };
    expect(field().type).toBe("password");
    const token = "test-service-token";
    await type(field(), token);
    await choose(ORIGIN);
    expect(field().value).toBe("");
    await choose("Work");
    await type(field(), token);
    await click("credential-provider-connect-save");
    current = { ...current, connections: [connection({ origin: "vault", tokenAuth: true })] };
    await click("identity-confirm");
    expect(credentialProviders.connect).toHaveBeenLastCalledWith({ origin: "vault", token });
    expect(find("credential-provider-connect")).toBeNull();
    expect(JSON.stringify(queryClient.getQueriesData({}))).not.toContain(token);
    await click(find("credential-provider-more", card("conn-a")));
    expect(find("credential-provider-pair-again")).toBeNull();
  });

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
    expect(state("conn-a")).toBe("Last synced just now");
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

  it("clears a copied pairing string once the provider is paired again", async () => {
    credentialProviders.createPairing
      .mockResolvedValueOnce({ pairing: PAIRING })
      .mockResolvedValueOnce({ pairing: `${PAIRING}-again` });
    await render();
    await click(find("credential-provider-pair", card("conn-b")));
    await click(card("conn-b").querySelector<HTMLElement>('button[aria-label="Copy"]'));
    const clipboard = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: clipboard },
      configurable: true,
    });
    await click(find("credential-provider-pair", card("conn-b")));
    expect(find("credential-provider-pairing-text", card("conn-b"))?.textContent).toBe(
      `${PAIRING}-again`,
    );
    expect(clipboard).toHaveBeenCalledWith("");
    expect(card("conn-b").textContent).not.toContain("Done clears");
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
      "Last synced just now",
    );
  });

  it("says the provider hasn't paired when a never-read provider doesn't answer", async () => {
    credentialProviders.sync.mockRejectedValueOnce(
      Object.assign(new Error("The provider didn't answer. Check that it is running and paired."), {
        code: "PROVIDER_UNREACHABLE",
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
