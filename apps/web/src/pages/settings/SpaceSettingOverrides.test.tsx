// @vitest-environment jsdom

import { flush } from "@rakazo/core/test-async";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { spaceSettings, memory, rpcForSpace, panels } = vi.hoisted(() => {
  const spaceSettings = { overrides: vi.fn(), setOverride: vi.fn() };
  const memory = { providerConfig: vi.fn(), disconnectProvider: vi.fn(), list: {}, budget: {} };
  return {
    spaceSettings,
    memory,
    // The other namespaces are only refreshed after a change.
    rpcForSpace: vi.fn((_spaceId: string) => ({
      spaceSettings,
      memory,
      models: {},
      me: vi.fn(),
      voice: {},
      approvalRules: {},
      autoReview: {},
      vault: {},
    })),
    panels: [] as string[],
  };
});

vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children?: ReactNode }) => children,
  useLingui: () => ({
    t: (parts: TemplateStringsArray, ...values: unknown[]) =>
      parts.reduce((text, part, index) => `${text}${index > 0 ? values[index - 1] : ""}${part}`),
  }),
}));
const toastError = vi.hoisted(() => vi.fn());
vi.mock("@rakazo/ui-web", () => {
  const Button = ({
    variant: _variant,
    size: _size,
    ...props
  }: ComponentProps<"button"> & { variant?: string; size?: string }) => (
    <button type="button" {...props} />
  );
  const Box = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  // Base UI's cancel closes through the dialog's onOpenChange.
  let close = () => {};
  return {
    Button,
    cn: (...classes: unknown[]) => classes.filter(Boolean).join(" "),
    SectionHeading: Box,
    toast: { error: toastError },
    AlertDialog: ({
      children,
      onOpenChange,
    }: {
      children?: ReactNode;
      onOpenChange: (open: boolean) => void;
    }) => {
      close = () => onOpenChange(false);
      return <div data-testid="confirm-dialog">{children}</div>;
    },
    AlertDialogAction: Button,
    AlertDialogCancel: (props: ComponentProps<"button">) => (
      <button type="button" {...props} onClick={() => close()} />
    ),
    AlertDialogContent: Box,
    AlertDialogDescription: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
    AlertDialogFooter: Box,
    AlertDialogHeader: Box,
    AlertDialogTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
  };
});
vi.mock("../../lib/query/rpc", () => ({
  rpc: { spaceSettings },
  rpcForSpace,
  createSpaceRpc: () => ({ spaceSettings, memory }),
  selectedSpaceId: () => "selected",
}));
vi.mock("../../components/computers/CloudComputerSizes", () => ({
  ComputerSizeRow: () => null,
  useCloudComputers: () => ({ data: null }),
}));
vi.mock("../model-settings/ModelSettingsOverlay", () => ({
  ModelSettingsOverlay: ({ scope }: { scope: string }) => {
    panels.push(`models:${scope}`);
    return <div data-testid="models-panel" />;
  },
}));
vi.mock("./MemorySettingsOverlay", () => ({
  MemoryProviderSettings: ({
    scope,
    onBusyChange,
  }: {
    scope: string;
    onBusyChange: (busy: boolean) => void;
  }) => {
    panels.push(`memory:${scope}`);
    return (
      <div data-testid="memory-panel">
        <button type="button" aria-label="Start connecting" onClick={() => onBusyChange(true)} />
        <button type="button" aria-label="Finish connecting" onClick={() => onBusyChange(false)} />
      </div>
    );
  },
}));
vi.mock("./VoiceSettingsOverlay", () => ({
  VoiceSettingsOverlay: ({ scope }: { scope: string }) => {
    panels.push(`voice:${scope}`);
    return <div data-testid="voice-panel" />;
  },
}));
vi.mock("../../components/settings/ApprovalRulesSettings", () => ({
  ApprovalRulesSettings: ({ scope }: { scope: string }) => {
    panels.push(`confirmations:${scope}`);
    return <div data-testid="confirmations-panel" />;
  },
}));
vi.mock("../../components/vault/VaultSettings", () => ({
  VaultSettings: ({
    scope,
    onBusyChange,
  }: {
    scope: string;
    onBusyChange: (busy: boolean) => void;
  }) => {
    panels.push(`credentials:${scope}`);
    return (
      <div data-testid="credentials-panel">
        <button type="button" aria-label="Start saving" onClick={() => onBusyChange(true)} />
        <button type="button" aria-label="Finish saving" onClick={() => onBusyChange(false)} />
      </div>
    );
  },
}));

import { QueryUserProvider } from "../../lib/query/query";
import { SpaceRpcProvider } from "../../lib/query/space-rpc";
import { SpaceSettingOverrides } from "./SpaceSettingOverrides";

let container: HTMLDivElement;
let root: Root;

async function render(children: ReactNode = <SpaceSettingOverrides onClose={() => undefined} />) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <QueryUserProvider value="user">
          <SpaceRpcProvider spaceId="space-a">{children}</SpaceRpcProvider>
        </QueryUserProvider>
      </QueryClientProvider>,
    );
  });
}

function button(label: string) {
  return container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
}

async function click(label: string) {
  const target = button(label);
  if (!target) throw new Error(`Missing ${label}`);
  await act(async () => target.click());
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  panels.length = 0;
  spaceSettings.overrides.mockReset();
  spaceSettings.setOverride.mockReset();
  memory.providerConfig.mockReset();
  memory.disconnectProvider.mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("follows the account until a setting is customized, then edits the Space's own copy", async () => {
  spaceSettings.overrides.mockResolvedValue([]);
  spaceSettings.setOverride.mockImplementation(
    async ({ setting, enabled }: { setting: string; enabled: boolean }) =>
      enabled ? [setting] : [],
  );
  await render();
  await vi.waitFor(() => expect(button("Customize Models")).not.toBeNull());
  expect(button("Customize Voice")?.textContent).toBe("Customize");
  expect(button("Customize Approvals")).not.toBeNull();
  expect(button("Customize Vault")).not.toBeNull();
  expect(container.textContent?.match(/Same as your account/g)).toHaveLength(4);
  expect(panels).toEqual([]);
  // The calls go to the space these settings are bound to, not the selected one.
  expect(rpcForSpace).toHaveBeenCalledWith("space-a");

  await click("Customize Voice");
  expect(spaceSettings.setOverride).toHaveBeenLastCalledWith({ setting: "voice", enabled: true });
  await vi.waitFor(() =>
    expect(container.querySelector('[data-testid="voice-panel"]')).not.toBeNull(),
  );
  expect(new Set(panels)).toEqual(new Set(["voice:space"]));
  expect(button("Use account settings for Voice")?.textContent).toBe("Use account settings");
  expect(container.textContent?.match(/Same as your account/g)).toHaveLength(3);

  await click("Use account settings for Voice");
  expect(spaceSettings.setOverride).toHaveBeenLastCalledWith({ setting: "voice", enabled: false });
  await vi.waitFor(() => expect(container.querySelector('[data-testid="voice-panel"]')).toBeNull());
  expect(button("Customize Voice")).not.toBeNull();
});

it("opens the panels a Space already customizes", async () => {
  spaceSettings.overrides.mockResolvedValue(["models", "confirmations"]);
  await render();
  await vi.waitFor(() =>
    expect(container.querySelector('[data-testid="models-panel"]')).not.toBeNull(),
  );
  expect(container.querySelector('[data-testid="confirmations-panel"]')).not.toBeNull();
  expect(container.querySelector('[data-testid="voice-panel"]')).toBeNull();
  expect(new Set(panels)).toEqual(new Set(["models:space", "confirmations:space"]));
});

it("shows a lone Space's overrides only once one is customized", async () => {
  spaceSettings.overrides.mockResolvedValue([]);
  await render(<SpaceSettingOverrides hideUntilCustomized onClose={() => undefined} />);
  await vi.waitFor(() => expect(spaceSettings.overrides).toHaveBeenCalled());
  await act(flush);
  expect(container.querySelector('[data-testid="space-setting-overrides"]')).toBeNull();

  spaceSettings.overrides.mockResolvedValue(["voice"]);
  await act(async () => root.unmount());
  root = createRoot(container);
  await render(<SpaceSettingOverrides hideUntilCustomized onClose={() => undefined} />);
  await vi.waitFor(() => expect(button("Use account settings for Voice")).not.toBeNull());
});

it("asks before going back to the defaults deletes the Space's own vault", async () => {
  spaceSettings.overrides.mockResolvedValue(["credentials"]);
  spaceSettings.setOverride.mockResolvedValue([]);
  await render();
  await vi.waitFor(() =>
    expect(container.querySelector('[data-testid="credentials-panel"]')).not.toBeNull(),
  );
  expect(new Set(panels)).toEqual(new Set(["credentials:space"]));
  const dialog = () => container.querySelector('[data-testid="confirm-dialog"]');

  // A credential still saving would land in the vault being deleted, so the reset waits for it.
  await click("Start saving");
  expect(button("Use account settings for Vault")?.disabled).toBe(true);
  await click("Finish saving");
  expect(button("Use account settings for Vault")?.disabled).toBe(false);

  await click("Use account settings for Vault");
  expect(spaceSettings.setOverride).not.toHaveBeenCalled();
  expect(dialog()?.textContent).toContain("Delete this Space's credentials?");
  const cancel = [...(dialog()?.querySelectorAll("button") ?? [])].find(
    (item) => item.textContent === "Cancel",
  );
  await act(async () => cancel?.click());
  expect(dialog()).toBeNull();
  expect(spaceSettings.setOverride).not.toHaveBeenCalled();

  await click("Use account settings for Vault");
  const confirm = [...(dialog()?.querySelectorAll("button") ?? [])].find(
    (item) => item.textContent === "Delete",
  );
  await act(async () => confirm?.click());
  expect(spaceSettings.setOverride).toHaveBeenCalledWith({
    setting: "credentials",
    enabled: false,
  });
  await vi.waitFor(() =>
    expect(container.querySelector('[data-testid="credentials-panel"]')).toBeNull(),
  );
  expect(dialog()).toBeNull();
  expect(button("Customize Vault")).not.toBeNull();
});

it("keeps the row as it was when customizing fails", async () => {
  spaceSettings.overrides.mockResolvedValue([]);
  spaceSettings.setOverride.mockRejectedValue(new Error("Space is unavailable"));
  await render();
  await vi.waitFor(() => expect(button("Customize Models")).not.toBeNull());
  await click("Customize Models");
  await vi.waitFor(() => expect(toastError).toHaveBeenCalledWith("Space is unavailable"));
  expect(button("Customize Models")).not.toBeNull();
  expect(panels).toEqual([]);
});

it("lets the Space's owner give it its own memory provider, and disconnects it only after asking", async () => {
  spaceSettings.overrides.mockResolvedValue([]);
  memory.providerConfig.mockResolvedValue(null);
  memory.disconnectProvider.mockResolvedValue({ ok: true });
  await render(<SpaceSettingOverrides ownsSpace onClose={() => undefined} />);
  await vi.waitFor(() => expect(button("Customize Memory provider")).not.toBeNull());
  expect(memory.providerConfig.mock.calls[0]?.[0]).toEqual({ scope: "space" });
  expect(container.textContent?.match(/Same as your account/g)).toHaveLength(5);

  // Nothing is saved until the Space's own provider connects, so customizing only opens it.
  await click("Customize Memory provider");
  expect(panels).toEqual(["memory:space"]);
  await click("Use account settings for Memory provider");
  expect(container.querySelector('[data-testid="memory-panel"]')).toBeNull();
  expect(memory.disconnectProvider).not.toHaveBeenCalled();

  memory.providerConfig.mockResolvedValue({
    provider: "notes",
    settings: {},
    defaultMemoryScope: "isolated",
    updatedAt: "2026-11-01T00:00:00.000Z",
  });
  await act(async () => root.unmount());
  root = createRoot(container);
  await render(<SpaceSettingOverrides ownsSpace hideUntilCustomized onClose={() => undefined} />);
  await vi.waitFor(() =>
    expect(container.querySelector('[data-testid="memory-panel"]')).not.toBeNull(),
  );
  await click("Use account settings for Memory provider");
  const dialog = container.querySelector('[data-testid="confirm-dialog"]');
  expect(dialog?.textContent).toContain("Disconnect this Space's memory provider?");
  const confirm = [...(dialog?.querySelectorAll("button") ?? [])].find(
    (item) => item.textContent === "Disconnect",
  );
  memory.providerConfig.mockResolvedValue(null);
  await act(async () => confirm?.click());
  expect(memory.disconnectProvider).toHaveBeenCalledWith({ scope: "space" });
});

it("leaves a member's Space following its owner's memory provider", async () => {
  spaceSettings.overrides.mockResolvedValue([]);
  await render();
  await vi.waitFor(() => expect(button("Customize Models")).not.toBeNull());
  expect(button("Customize Memory provider")).toBeNull();
  expect(memory.providerConfig).not.toHaveBeenCalled();
});

it("keeps settings open while the Space's own memory provider saves", async () => {
  spaceSettings.overrides.mockResolvedValue([]);
  memory.providerConfig.mockResolvedValue(null);
  const onBusyChange = vi.fn();
  await render(
    <SpaceSettingOverrides ownsSpace onBusyChange={onBusyChange} onClose={() => undefined} />,
  );
  await vi.waitFor(() => expect(button("Customize Memory provider")).not.toBeNull());
  await click("Customize Memory provider");
  await click("Start connecting");
  expect(onBusyChange).toHaveBeenLastCalledWith(true);
  expect(button("Use account settings for Memory provider")?.disabled).toBe(true);
  await click("Finish connecting");
  expect(onBusyChange).toHaveBeenLastCalledWith(false);
});

it("shows a lone Space's failed memory lookup with Retry", async () => {
  spaceSettings.overrides.mockResolvedValue([]);
  memory.providerConfig.mockRejectedValue(new Error("Memory is unavailable"));
  await render(<SpaceSettingOverrides ownsSpace hideUntilCustomized onClose={() => undefined} />);
  await vi.waitFor(() => expect(container.textContent).toContain("Memory is unavailable"));
  expect(container.querySelector('[role="alert"] button')?.textContent).toBe("Retry");
});
