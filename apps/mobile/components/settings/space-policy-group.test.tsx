// @vitest-environment jsdom

import type { SpacePolicyView } from "@rakazo/contracts";
import { notifyManager } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { queryClient } from "../../lib/query/query";
import { SpacePolicyGroup } from "./space-policy-group";

const { rpc } = vi.hoisted(() => ({ rpc: vi.fn() }));
vi.mock("../../lib/native/announce", () => ({ announceToScreenReader: vi.fn() }));
vi.mock("../../lib/api/api", () => ({
  rpc,
  currentApiBase: () => "http://api.test",
  selectedSpaceId: () => "space-1",
  captureApiRequestContext: async () => ({
    apiBase: "http://api.test",
    sessionGeneration: 1,
    headers: { "x-rakazo-space-id": "space-1" },
  }),
}));
vi.mock("../../lib/api/session", () => ({ currentSessionGeneration: () => 1 }));
vi.mock("../ui/menu-picker", () => ({ MenuPicker: () => null }));
vi.mock("./settings-group", () => ({
  SettingsGroup: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  SettingsSwitch: ({
    label,
    value,
    onChange,
  }: {
    label: string;
    value: boolean;
    onChange: (on: boolean) => void;
  }) => (
    <input type="checkbox" aria-label={label} checked={value} onChange={() => onChange(!value)} />
  ),
}));
notifyManager.setScheduler((callback) => callback());

const limited: SpacePolicyView = {
  model: null,
  membersCreateBots: true,
  allowedTools: ["app:github"],
  canEdit: true,
  tools: [
    { key: "app:github", kind: "app", name: "GitHub" },
    { key: "app:notion", kind: "app", name: "Notion" },
  ],
};

let root: Root;
let container: HTMLDivElement;
let view: SpacePolicyView;
let members: unknown[];
beforeEach(() => {
  vi.clearAllMocks();
  queryClient.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  root = createRoot(container);
  view = limited;
  members = [{ userId: "owner" }];
  rpc.mockImplementation(async (procedure: string, input: unknown) => {
    if (procedure === "spacePolicy/get") return view;
    if (procedure === "spaces/members/list") return { members };
    if (procedure === "models/list") return [];
    if (procedure === "me") return {};
    if (procedure === "spacePolicy/save") return { ...view, ...(input as object) };
    throw new Error(`unexpected ${procedure}`);
  });
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function render() {
  await act(async () =>
    root.render(
      <SpacePolicyGroup spaceId="space-1" target={{ scope: "space", spaceId: "space-1" }} />,
    ),
  );
  await vi.waitFor(() => {
    expect(rpc).toHaveBeenCalled();
    expect(queryClient.isFetching()).toBe(0);
  });
}
const toggle = (label: string) =>
  container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);

it("shows owners their policies only once someone else joins or a limit is set", async () => {
  view = { ...limited, canEdit: false };
  await render();
  expect(toggle("Limit tools")).toBeNull();

  queryClient.clear();
  view = { ...limited, allowedTools: null };
  await render();
  expect(toggle("Limit tools")).toBeNull();

  queryClient.clear();
  members = [{ userId: "owner" }, { userId: "member" }];
  await render();
  await vi.waitFor(() => expect(toggle("Limit tools")?.checked).toBe(false));
});

it("saves the whole policy when an owner allows another tool", async () => {
  await render();
  await vi.waitFor(() => expect(toggle("Notion")).not.toBeNull());
  expect(toggle("GitHub")?.checked).toBe(true);
  await act(async () => toggle("Notion")?.click());
  await vi.waitFor(() =>
    expect(rpc).toHaveBeenCalledWith(
      "spacePolicy/save",
      { model: null, membersCreateBots: true, allowedTools: ["app:github", "app:notion"] },
      expect.anything(),
    ),
  );
});
