// @vitest-environment jsdom

import { i18n } from "@lingui/core";
import type { ReactNode } from "react";
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createQueryRoot } from "../../lib/query/query-root.test-support";

vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({
    t: (parts: TemplateStringsArray, ...values: unknown[]) =>
      parts.reduce((text, part, index) => `${text}${values[index - 1] ?? ""}${part}`),
  }),
  Trans: ({ children }: { children: ReactNode }) => children,
  Plural: ({ value, one, other }: { value: number; one: string; other: string }) =>
    (value === 1 ? one : other).replace("#", String(value)),
}));

const garden = [
  { id: "bot-chief", name: "Chief" },
  { id: "bot-juniper", name: "Juniper" },
  { id: "bot-otter", name: "Otter" },
];
const client = vi.hoisted(() => ({
  bots: { list: async (): Promise<{ id: string; name: string }[]> => [] },
  groups: {
    list: async () => [
      {
        id: "group-garden",
        name: "Garden team",
        members: [{ botId: "bot-juniper" }, { botId: "bot-otter" }],
      },
    ],
  },
}));
vi.mock("../../lib/query/rpc", () => ({
  rpc: client,
  rpcForSpace: () => client,
  createSpaceRpc: () => client,
  selectedSpaceId: () => null,
}));

import { ExportBotsDialog } from "./ExportBotsDialog";

let container: HTMLDivElement;
let root: ReturnType<typeof createQueryRoot>;

beforeEach(() => {
  i18n.load("en", {});
  i18n.activate("en");
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createQueryRoot(container);
});

async function open(bots: { id: string; name: string }[]) {
  client.bots.list = async () => bots;
  await act(async () => {
    root.render(
      <ExportBotsDialog spaceId="space-1" onClose={() => {}} onPendingChange={() => {}} />,
    );
  });
  await vi.waitFor(() => expect(document.body.textContent).toContain(bots[0]!.name));
}

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function checkbox(label: string) {
  const row = [...document.querySelectorAll("label")].find((item) => item.textContent === label)!;
  return row.querySelector<HTMLElement>('[role="checkbox"]')!;
}

it("shows a partly ticked group as partly ticked, and ticks all of its bots when clicked", async () => {
  await open(garden);
  await act(async () => checkbox("Otter").click());
  expect(checkbox("Garden team").hasAttribute("data-indeterminate")).toBe(true);

  await act(async () => checkbox("Garden team").click());
  expect(checkbox("Otter").getAttribute("aria-checked")).toBe("true");
  expect(checkbox("Garden team").getAttribute("aria-checked")).toBe("true");
});

it("asks for fewer bots than one export takes before sending any", async () => {
  await open(
    Array.from({ length: 1001 }, (_, index) => ({ id: `bot-${index}`, name: `Bed ${index}` })),
  );
  const button = [...document.querySelectorAll("button")].find(
    (item) => item.textContent === "Export 1001 bots",
  )!;
  expect(button.disabled).toBe(true);
  expect(document.body.textContent).toContain("Choose at most 1000 bots at a time.");
});
