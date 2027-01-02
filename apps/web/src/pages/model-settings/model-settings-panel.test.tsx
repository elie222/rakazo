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
  Field: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  FieldLabel: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  OptionSelect: ({
    value,
    options,
    onValueChange,
  }: {
    value: string;
    options: { value: string; label: string }[];
    onValueChange: (value: string) => void;
  }) => (
    <>
      <output data-testid="response-timeout">
        {options.find((option) => option.value === value)?.label}
      </output>
      <button type="button" onClick={() => onValueChange("20")}>
        Pick 20
      </button>
    </>
  ),
  ModelSettingsFields: ({
    maxTokens,
    onMaxTokensChange,
    responseTimeout,
  }: {
    maxTokens: string;
    onMaxTokensChange: (value: string) => void;
    responseTimeout?: ReactNode;
  }) => (
    <>
      <output>{maxTokens}</output>
      {responseTimeout}
      <button type="button" onClick={() => onMaxTokensChange("2048")}>
        Edit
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

function Panel({
  accountResponseTimeoutMinutes = null,
}: {
  accountResponseTimeoutMinutes?: number | null;
} = {}) {
  const queries = useSpaceQueries();
  const saved = useQuery(queries.models.credentials.queryOptions()).data?.[0];
  return saved ? (
    <ModelSettingsPanel
      credential={saved}
      modelId="model-1"
      entry={undefined}
      accountResponseTimeoutMinutes={accountResponseTimeoutMinutes}
    />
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

it("shows only a model's own response timeout and leaves an inherited one out of a save", async () => {
  client.models.credentials.mockResolvedValue([{ ...credential, responseTimeoutMinutes: 5 }]);
  client.models.saveModelSettings.mockResolvedValue({ ok: true });
  await act(async () => root.render(<Panel accountResponseTimeoutMinutes={10} />));

  const timeout = () => host.querySelector('[data-testid="response-timeout"]');
  await vi.waitFor(() => expect(timeout()?.textContent).toBe("Default (5 minutes)"));
  await act(async () => button("Edit")?.click());
  await act(async () => button("Save")?.click());
  await vi.waitFor(() => expect(toast.success).toHaveBeenCalledWith("Saved"));

  expect(client.models.saveModelSettings).toHaveBeenCalledWith({
    credentialId: "connection-1",
    modelId: "model-1",
    settings: { images: false, maxTokens: 2048, reasoning: false },
  });

  await act(async () => button("Pick 20")?.click());
  expect(timeout()?.textContent).toBe("20 minutes");
  await act(async () => button("Save")?.click());
  await vi.waitFor(() =>
    expect(client.models.saveModelSettings).toHaveBeenLastCalledWith({
      credentialId: "connection-1",
      modelId: "model-1",
      settings: { images: false, reasoning: false, responseTimeoutMinutes: 20 },
    }),
  );
});
