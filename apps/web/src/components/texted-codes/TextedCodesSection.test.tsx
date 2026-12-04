// @vitest-environment jsdom

import type { TextedCodesStatus } from "@rakazo/contracts";
import { flush } from "@rakazo/core/test-async";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const textedCodes = vi.hoisted(() => ({
  get: vi.fn(),
  createPairing: vi.fn(),
  setEnabled: vi.fn(),
  removeSender: vi.fn(),
  disconnect: vi.fn(),
}));

vi.mock("../../lib/query/rpc", () => {
  const client = { textedCodes };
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

import { setLabs } from "../../lib/bootstrap";
import { TextedCodesSection } from "./TextedCodesSection";

const unpaired: TextedCodesStatus = {
  paired: false,
  enabled: false,
  connected: false,
  lastFillAt: null,
  senders: [],
};
const paired: TextedCodesStatus = {
  paired: true,
  enabled: true,
  connected: true,
  lastFillAt: null,
  senders: [
    {
      id: "sender-1",
      sender: "FINCHBANK",
      site: "example.test",
      createdAt: "2026-12-01T10:00:00.000Z",
    },
  ],
};

let container: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;
const settle = () => act(flush);
const find = (testId: string) => document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);

async function render() {
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <TextedCodesSection />
      </QueryClientProvider>,
    );
  });
  await settle();
}

async function click(target: HTMLElement | null) {
  if (!target) throw new Error("Missing element");
  await act(async () => target.click());
  await settle();
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  for (const procedure of Object.values(textedCodes)) procedure.mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(async () => {
  setLabs([]);
  await act(async () => root.unmount());
  queryClient.clear();
  container.remove();
  vi.unstubAllGlobals();
});

describe("TextedCodesSection", () => {
  it("is hidden, and reads nothing, until Texted codes are on in Labs", async () => {
    await render();
    expect(find("texted-codes")).toBeNull();
    expect(textedCodes.get).not.toHaveBeenCalled();
  });

  it("pairs a relay and shows its pairing string once", async () => {
    setLabs(["texted_codes"]);
    textedCodes.get.mockResolvedValue(unpaired);
    textedCodes.createPairing.mockResolvedValueOnce({ pairing: "tcr1.relay.key.server" });
    await render();
    expect(find("texted-codes-state")?.textContent).toBe("Not set up");
    textedCodes.get.mockResolvedValue({ ...paired, senders: [] });
    await click(find("texted-codes-pair"));
    expect(find("credential-provider-pairing-text")?.textContent).toBe("tcr1.relay.key.server");
    expect(find("credential-provider-pairing")?.textContent).toContain("relay's pair command");
  });

  it("lists the senders it may use, each removable", async () => {
    setLabs(["texted_codes"]);
    textedCodes.get.mockResolvedValue(paired);
    textedCodes.removeSender.mockResolvedValueOnce({ ...paired, senders: [] });
    await render();
    expect(find("texted-codes-senders")?.textContent).toContain("FINCHBANK");
    await click(find("texted-codes-sender-remove"));
    expect(textedCodes.removeSender).toHaveBeenCalledWith({ id: "sender-1" });
    expect(find("texted-codes-senders")).toBeNull();
  });
});
