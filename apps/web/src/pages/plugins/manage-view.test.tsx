// @vitest-environment jsdom
import type { CapabilityInstall, ConnectionCatalogItem } from "@rakazo/contracts";
import type { ReactElement, ReactNode } from "react";
import { act, cloneElement } from "react";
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
vi.mock("@rakazo/ui-web", async () => {
  const { createElement } = await import("react");
  return {
    Button: ({
      children,
      onClick,
      disabled,
      type,
      "aria-label": ariaLabel,
      "aria-describedby": describedBy,
    }: {
      children?: ReactNode;
      onClick?: () => void;
      disabled?: boolean;
      type?: "button" | "submit";
      "aria-label"?: string;
      "aria-describedby"?: string;
    }) =>
      createElement(
        "button",
        {
          type: type ?? "button",
          onClick,
          disabled,
          "aria-label": ariaLabel,
          "aria-describedby": describedBy,
        },
        children,
      ),
    DropdownMenu: ({ children }: { children?: ReactNode }) => createElement("div", null, children),
    DropdownMenuTrigger: ({ render, children }: { render: ReactElement; children?: ReactNode }) =>
      cloneElement(render, undefined, children),
    DropdownMenuContent: ({ children }: { children?: ReactNode }) =>
      createElement("div", { role: "menu" }, children),
    DropdownMenuItem: ({ children, onClick }: { children?: ReactNode; onClick?: () => void }) =>
      createElement("button", { type: "button", role: "menuitem", onClick }, children),
    DropdownMenuSeparator: () => null,
  };
});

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

it("lets connected apps open, manage, and remove from Your apps without an Added button", () => {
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

  act(() => {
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
  act(() => {
    buttons.find((button) => button.textContent === "Postiz")?.click();
  });
  expect(onOpenApp).toHaveBeenCalledWith(item);
  act(() => {
    buttons.find((button) => button.textContent === "Manage")?.click();
  });
  expect(onOpenDetail).toHaveBeenCalledWith(item);
  act(() => {
    buttons.find((button) => button.textContent === "Remove")?.click();
  });
  expect(uninstall).toHaveBeenCalledWith(item);
});
