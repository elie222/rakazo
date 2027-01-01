// @vitest-environment ctrl-dom

import { i18n } from "@lingui/core";
import type { ModelCredential } from "@rakazo/contracts";
import { QueryClient, useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useSpaceQueries } from "../../lib/query/query";
import { createQueryRoot } from "../../lib/query/query-root.test-support";

const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));
vi.mock("@rakazo/ui-web", () => ({
  toast,
  Button: ({ children, onClick }: { children: ReactNode; onClick?: () => void }) => (
    <button type="button" onClick={onClick}>
      {children}
    </button>
  ),
  FormActions: ({ children, destructive }: { children?: ReactNode; destructive?: ReactNode }) => (
    <div>
      {destructive}
      {children}
    </div>
  ),
  ModelSettingsFields: ({
    maxTokens,
    onMaxTokensChange,
    onContextTrimChange,
  }: {
    maxTokens: string;
    onMaxTokensChange: (value: string) => void;
    onContextTrimChange: (value: string) => void;
  }) => (
    <>
      <output>{maxTokens}</output>
      <button type="button" onClick={() => onMaxTokensChange("2048")}>
        Edit
      </button>
      <button type="button" onClick={() => onContextTrimChange("80")}>
        80%
      </button>
    </>
  ),
}));

const client = vi.hoisted(() => ({
  models: {
    credentials: vi.fn(),
    list: vi.fn(async () => []),
    saveModelSettings: vi.fn(async () => ({ ok: true as const })),
  },
}));
vi.mock("../../lib/query/rpc", () => ({
  rpc: client,
  rpcForSpace: () => client,
  createSpaceRpc: () => client,
  selectedSpaceId: () => null,
}));

import { ModelSettingsPanel } from "./model-settings-panel";

const credential = {
  id: "connection-1",
  provider: "provider-a",
  label: "Connection",
  hasKey: true,
  isDefault: true,
} as ModelCredential;

function Panel() {
  const queries = useSpaceQueries();
  const saved = useQuery(queries.models.credentials.queryOptions()).data?.[0];
  return saved ? (
    <ModelSettingsPanel credential={saved} modelId="model-1" entry={undefined} />
  ) : null;
}

let host: HTMLDivElement;
let root: ReturnType<typeof createQueryRoot>;

beforeEach(() => {
  i18n.load("en", {});
  i18n.activate("en");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.body.appendChild(document.createElement("div"));
  root = createQueryRoot(host, new QueryClient({ defaultOptions: { queries: { retry: false } } }));
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const button = (label: string) =>
  [...host.querySelectorAll("button")].find((node) => node.textContent === label);

it("keeps showing what was saved when reading the connections again fails", async () => {
  client.models.credentials
    .mockResolvedValueOnce([credential])
    .mockRejectedValue(new Error("offline"));
  await act(async () => root.render(<Panel />));

  await vi.waitFor(() => expect(button("Edit")).toBeDefined());
  await act(async () => button("Edit")?.click());
  await act(async () => button("Save")?.click());
  await vi.waitFor(() => expect(toast.success).toHaveBeenCalledWith("Saved"));

  expect(client.models.saveModelSettings).toHaveBeenCalledWith({
    credentialId: "connection-1",
    modelId: "model-1",
    settings: { images: false, maxTokens: 2048, reasoning: false },
  });
  expect(client.models.credentials).toHaveBeenCalledTimes(2);
  expect(host.querySelector("output")?.textContent).toBe("2048");
  expect(button("Save")).toBeUndefined();
});

it("saves a chosen trim threshold with the model's other settings", async () => {
  client.models.credentials.mockResolvedValueOnce([
    { ...credential, modelSettings: { "model-1": { maxTokens: 1024 } } },
  ]);
  await act(async () => root.render(<Panel />));

  await vi.waitFor(() => expect(button("80%")).toBeDefined());
  await act(async () => button("80%")?.click());
  await act(async () => button("Save")?.click());
  await vi.waitFor(() =>
    expect(client.models.saveModelSettings).toHaveBeenCalledWith({
      credentialId: "connection-1",
      modelId: "model-1",
      settings: { images: false, maxTokens: 1024, reasoning: false, contextTrimPercent: 80 },
    }),
  );
});
