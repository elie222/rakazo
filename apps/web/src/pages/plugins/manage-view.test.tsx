// @vitest-environment jsdom
import type { CapabilityInstall, ConnectionCatalogItem } from "@rakazo/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ManageView } from "./manage-view";
import type { TileContext } from "./parts";
import type { PluginConnections } from "./use-plugin-connections";

vi.mock("./parts", () => ({
  ConnectionStatus: () => null,
  ConnectorIcon: () => null,
  ViewTitle: () => null,
}));
vi.mock("../../components/integrations/plugin-marketplace", () => ({
  PluginLogo: () => null,
  ROW_BUTTON: "",
  ROW_HOVER: "",
  ROW_SHELL: "",
}));
vi.mock("../../components/integrations/space-availability", () => ({
  AvailabilityControl: () => null,
  AvailabilityLabel: () => null,
}));

function source(id: string, name: string): CapabilityInstall {
  return {
    id,
    name,
    kind: "api",
    source: "https://example.test/openapi.json",
  } as CapabilityInstall;
}

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("names each Remove button after the source it removes", () => {
  const sources = [source("src-billing", "Billing API"), source("src-docs", "Docs GraphQL")];
  const state = {
    mcpError: null,
    mcpQuery: { refetch: vi.fn() },
    sources,
    pending: null,
    refresh: vi.fn(),
  } as unknown as PluginConnections;

  act(() => {
    root.render(
      <ManageView
        state={state}
        tileContext={{} as TileContext}
        connectedItems={[]}
        connectorInstalls={[]}
        standaloneServers={[]}
        appCount={sources.length}
        sourceError={null}
        confirmingSource={null}
        onRemoveSource={vi.fn()}
        installedSelection={vi.fn()}
        pluginServers={() => []}
        onOpenPlugin={vi.fn()}
        onBack={vi.fn()}
      />,
    );
  });

  const removeButtons = [...host.querySelectorAll("button")].filter(
    (button) => button.textContent === "Remove",
  );
  const described = removeButtons.map((button) => {
    const id = button.getAttribute("aria-describedby") ?? "";
    return document.getElementById(id)?.textContent;
  });
  expect(described).toEqual(["Billing API", "Docs GraphQL"]);
});

it("lets connected apps open, manage, and remove from Your apps without an Added button", async () => {
  const item = {
    connectorId: "composio",
    slug: "postiz",
    name: "Postiz",
    logo: null,
    connected: true,
    noAuth: false,
  } as ConnectionCatalogItem;
  const onOpenApp = vi.fn();
  const onOpenDetail = vi.fn();
  const uninstall = vi.fn();
  const state = {
    mcpError: null,
    mcpQuery: { refetch: vi.fn() },
    sources: [],
    connections: [],
    pending: null,
    refresh: vi.fn(),
    uninstall,
  } as unknown as PluginConnections;
  const tileContext = {
    connections: state,
    pluginForApp: new Map(),
    onOpenApp,
    onOpenDetail,
  } as unknown as TileContext;

  await act(async () => {
    root.render(
      <ManageView
        state={state}
        tileContext={tileContext}
        connectedItems={[item]}
        connectorInstalls={[]}
        standaloneServers={[]}
        appCount={1}
        sourceError={null}
        confirmingSource={null}
        onRemoveSource={vi.fn()}
        installedSelection={vi.fn()}
        pluginServers={() => []}
        onOpenPlugin={vi.fn()}
        onBack={vi.fn()}
      />,
    );
  });

  const buttons = [...host.querySelectorAll("button")];
  expect(buttons.some((button) => button.textContent === "Added")).toBe(false);
  await act(async () => {
    buttons.find((button) => button.textContent === "Postiz")?.click();
  });
  expect(onOpenApp).toHaveBeenCalledWith(item);

  const actionsTrigger = host.querySelector<HTMLButtonElement>(
    'button[aria-label="Actions for Postiz"]',
  );
  expect(actionsTrigger).not.toBeNull();
  await act(async () => {
    actionsTrigger?.click();
  });
  const menuItems = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
  expect(menuItems().map((el) => el.textContent)).toEqual(["Manage", "Remove"]);
  await act(async () => {
    menuItems()
      .find((el) => el.textContent === "Manage")
      ?.click();
  });
  expect(onOpenDetail).toHaveBeenCalledWith(item);

  await act(async () => {
    actionsTrigger?.click();
  });
  const removeItem = menuItems().find((el) => el.textContent === "Remove");
  expect(removeItem?.dataset.variant).toBe("destructive");
  await act(async () => {
    removeItem?.click();
  });
  expect(uninstall).toHaveBeenCalledWith(item);
});

it("disables Remove for other connected apps while another uninstall is pending", async () => {
  const first = {
    connectorId: "composio",
    slug: "screenshotone",
    name: "ScreenshotOne",
    logo: null,
    connected: true,
    noAuth: false,
  } as ConnectionCatalogItem;
  const second = {
    connectorId: "composio",
    slug: "postiz",
    name: "Postiz",
    logo: null,
    connected: true,
    noAuth: false,
  } as ConnectionCatalogItem;
  const state = {
    mcpError: null,
    mcpQuery: { refetch: vi.fn() },
    sources: [],
    connections: [],
    pending: "uninstall:composio:screenshotone",
    refresh: vi.fn(),
    uninstall: vi.fn(),
  } as unknown as PluginConnections;
  const tileContext = {
    connections: state,
    pluginForApp: new Map(),
    onOpenApp: vi.fn(),
    onOpenDetail: vi.fn(),
  } as unknown as TileContext;

  await act(async () => {
    root.render(
      <ManageView
        state={state}
        tileContext={tileContext}
        connectedItems={[first, second]}
        connectorInstalls={[]}
        standaloneServers={[]}
        appCount={2}
        sourceError={null}
        confirmingSource={null}
        onRemoveSource={vi.fn()}
        installedSelection={vi.fn()}
        pluginServers={() => []}
        onOpenPlugin={vi.fn()}
        onBack={vi.fn()}
      />,
    );
  });

  expect(host.textContent).toContain("Removing…");
  const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="Actions for Postiz"]');
  await act(async () => {
    trigger?.click();
  });
  const removeItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
    (el) => el.textContent === "Remove",
  );
  expect(removeItem?.getAttribute("aria-disabled")).toBe("true");
});
