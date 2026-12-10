// @vitest-environment jsdom

import { flush } from "@rakazo/core/test-async";
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { createQueryRoot as createRoot } from "../../lib/query/query-root.test-support";

const { clients, limits } = vi.hoisted(() => {
  const space = (bots: unknown[], routines: unknown[]) => ({
    spaces: {
      list: vi.fn(async () => ({
        current: { id: "space-a" },
        spaces: [
          { id: "space-a", name: "Home" },
          { id: "space-b", name: "Work" },
        ],
      })),
    },
    bots: { list: vi.fn(async () => bots) },
    models: {
      credentials: vi.fn(async () => [{ id: "c1", provider: "anthropic" }]),
      list: vi.fn(async () => []),
    },
    routines: {
      listForMentions: vi.fn(async ({ botIds }: { botIds: string[] }) =>
        botIds.map((botId) => ({
          botId,
          routines: routines.filter((routine) => (routine as { botId: string }).botId === botId),
        })),
      ),
      update: vi.fn(async () => ({})),
    },
  });
  const clients = {
    "space-a": space(
      [
        {
          id: "b1",
          name: "Archie",
          modelProvider: null,
          modelId: null,
          conversationMode: "shared",
        },
        {
          id: "b2",
          name: "Hidden",
          modelProvider: null,
          modelId: null,
          conversationMode: "private",
          canChangeConversationMode: false,
        },
      ],
      [
        {
          id: "r1",
          botId: "b1",
          name: "Morning digest",
          modelProvider: "anthropic",
          modelId: "claude-sonnet-5-5",
        },
        { id: "r2", botId: "b1", name: "Not mine", editable: false },
      ],
    ),
    "space-b": space(
      [
        {
          id: "b3",
          name: "Scout",
          modelProvider: "anthropic",
          modelId: "claude-opus-5-5",
          conversationMode: "private",
          canChangeConversationMode: true,
        },
      ],
      [],
    ),
  };
  return { clients, limits: { model: undefined as unknown } };
});

vi.mock("../../lib/query/rpc", () => ({
  rpc: clients["space-a"],
  rpcForSpace: (spaceId: keyof typeof clients) => clients[spaceId],
  createSpaceRpc: () => clients["space-a"],
  selectedSpaceId: () => "space-a",
}));
vi.mock("../../lib/spaces/space-policy", () => ({ useMemberLimits: () => limits }));
vi.mock("../shell/composer/composer-model-picker", () => ({
  ComposerModelPicker: ({ bot }: { bot: { id: string } }) => (
    <span data-testid="bot-picker">{bot.id}</span>
  ),
}));
vi.mock("@rakazo/ui-web", async (original) => ({
  ...(await original<typeof import("@rakazo/ui-web")>()),
  OptionSelect: ({
    id,
    value,
    options,
    onValueChange,
  }: {
    id: string;
    value: string;
    options: { value: string; label: string }[];
    onValueChange: (value: string) => void;
  }) => (
    <select id={id} value={value} onChange={(event) => onValueChange(event.target.value)}>
      {options.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  ),
}));

import { ModelsInUse } from "./models-in-use";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  document.body.innerHTML = "";
  limits.model = undefined;
  vi.clearAllMocks();
});

async function renderOpen() {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<ModelsInUse />));
  expect(host.textContent).toBe("Models in use");
  await act(async () => host.querySelector("button")?.click());
  // Spaces, then each Space's bots, then their routines.
  for (let step = 0; step < 4; step++) await act(flush);
  return { host, unmount: () => act(() => root.unmount()) };
}

it("lists the bots and routines the member may change, by Space", async () => {
  const { host, unmount } = await renderOpen();
  expect(host.textContent).toContain("Home");
  expect(host.textContent).toContain("Work");
  const archie = host.querySelector('[data-testid="models-in-use-bot-b1"]');
  expect(archie?.textContent).toContain("Main model");
  const scout = host.querySelector('[data-testid="models-in-use-bot-b3"]');
  expect(scout?.textContent).toContain("Own model");
  // Another member's private bot and routine are not this member's to change.
  expect(host.querySelector('[data-testid="models-in-use-bot-b2"]')).toBeNull();
  expect(host.querySelector('[data-testid="models-in-use-routine-r2"]')).toBeNull();
  expect(clients["space-a"].routines.listForMentions).toHaveBeenCalledWith(
    { botIds: ["b1"] },
    expect.anything(),
  );
  const select = host.querySelector<HTMLSelectElement>(
    '[data-testid="models-in-use-routine-r1"] select',
  );
  expect(select?.value).toBe(select?.options[1]?.value);
  unmount();
});

it("moves a routine back onto its bot's model", async () => {
  const { host, unmount } = await renderOpen();
  const select = host.querySelector<HTMLSelectElement>(
    '[data-testid="models-in-use-routine-r1"] select',
  )!;
  await act(async () => {
    select.value = "";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(clients["space-a"].routines.update).toHaveBeenCalledWith({
    routineId: "r1",
    modelProvider: null,
    modelId: null,
    thinkingLevel: null,
  });
  unmount();
});

it("leaves out a Space that runs every bot on one model", async () => {
  limits.model = { provider: "anthropic", modelId: "claude-sonnet-5-5" };
  const { host, unmount } = await renderOpen();
  expect(host.querySelector('[data-testid^="models-in-use-bot-"]')).toBeNull();
  unmount();
});
