// @vitest-environment jsdom
import type { AgentSkill, AgentSkillCatalogEntry, AgentSkillEdit } from "@rakazo/contracts";
import { flush } from "@rakazo/core/test-async";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  list: vi.fn(),
  get: vi.fn(),
  history: vi.fn(),
  setEditUndone: vi.fn(),
}));
vi.mock("../../components/integrations/space-availability", () => ({
  AvailabilityControl: () => null,
  AvailabilityLabel: () => null,
  reachesOtherSpaces: () => false,
  useOwnSpaces: () => [],
}));
vi.mock("../../lib/query/rpc", () => {
  const client = { agentSkills: api };
  return {
    rpc: client,
    rpcForSpace: () => client,
    createSpaceRpc: () => client,
    selectedSpaceId: () => null,
  };
});
vi.mock("../../lib/spaces/organizations", () => ({
  useOrganizations: () => ({ organizations: [], activeOrganizationId: null }),
}));

import { AgentSkills } from "./KnowledgeSection";

const entry: AgentSkillCatalogEntry = {
  id: "skill-1",
  name: "weekly-review",
  description: "d",
  source: "user",
  readOnly: false,
};
const skill = (content: string): AgentSkill => ({
  ...entry,
  content,
  createdAt: new Date(0).toISOString(),
  updatedAt: new Date(0).toISOString(),
});
const edit: AgentSkillEdit = {
  id: "edit-1",
  path: null,
  byBot: true,
  createdAt: new Date(0).toISOString(),
  undone: false,
  canToggle: true,
  hiddenChanges: 2,
  lines: [{ kind: "added", text: "two" }],
};

let container: HTMLDivElement;
let root: Root;
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  api.list.mockResolvedValue([entry]);
  api.get.mockResolvedValue(skill("two"));
  api.history.mockResolvedValue([edit]);
  api.setEditUndone.mockImplementation(async () => {
    api.get.mockResolvedValue(skill("one"));
    return skill("one");
  });
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <AgentSkills />
      </QueryClientProvider>,
    ),
  );
  await act(flush);
  await press("weekly-review");
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function press(label: string) {
  const button = [...container.querySelectorAll("button")].find(
    (b) => b.getAttribute("aria-label") === label || b.textContent?.startsWith(label),
  );
  if (!button) throw new Error(`Missing ${label}`);
  await act(async () => button.click());
  await act(flush);
}
const editor = () => container.querySelector("textarea")!;
async function rollBack() {
  await press("See edit history");
  expect(container.textContent).toContain("2 changed lines not shown");
  await press("Roll back");
  expect(api.setEditUndone.mock.calls[0]?.[0]).toEqual({
    skillId: "skill-1",
    editId: "edit-1",
    undone: true,
  });
  await press("Back");
}

it("shows the rolled back text in the editor", async () => {
  await rollBack();
  expect(editor().value).toBe("one");
});

it("shows the bot's newer text in the editor after its history", async () => {
  await press("See edit history");
  api.get.mockResolvedValue(skill("three"));
  await press("Back");
  expect(editor().value).toBe("three");
});

it("keeps unsaved text across a roll back", async () => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
      editor(),
      "my draft",
    );
    editor().dispatchEvent(new Event("input", { bubbles: true }));
  });
  await rollBack();
  expect(editor().value).toBe("my draft");
});
