// @vitest-environment ctrl-dom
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
  lastEdit: vi.fn(),
  setEditUndone: vi.fn(),
  update: vi.fn(),
}));
vi.mock("../../components/integrations/space-availability", () => ({
  AvailabilityControl: ({ onChanged }: { onChanged: () => void }) => (
    <button type="button" onClick={onChanged}>
      Change availability
    </button>
  ),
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

import { spaceChanged } from "../../lib/query/space-changes";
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
  createdAt: new Date(0).toISOString(),
  undone: false,
  canToggle: true,
  hiddenChanges: 2,
  lines: [{ kind: "added", text: "two" }],
};

let container: HTMLDivElement;
let root: Root;
let client: QueryClient;
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  api.list.mockResolvedValue([entry]);
  api.get.mockResolvedValue(skill("two"));
  api.history.mockResolvedValue([edit]);
  api.lastEdit.mockResolvedValue(null);
  api.setEditUndone.mockImplementation(async () => {
    api.get.mockResolvedValue(skill("one"));
    return skill("one");
  });
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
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
async function write(text: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
      editor(),
      text,
    );
    editor().dispatchEvent(new Event("input", { bubbles: true }));
  });
}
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

it("names who made the latest edit, and follows a bot's edit and a roll back", async () => {
  api.lastEdit.mockResolvedValue({ editorName: "Review bot" });
  await act(async () => spaceChanged("capabilities", client));
  await act(flush);
  await press("Edited by Review bot");
  api.lastEdit.mockResolvedValue({});
  await press("Roll back");
  await press("Back");
  await press("Edited by Member");
  expect(container.textContent).toContain("Changes");
});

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
  await write("my draft");
  await rollBack();
  expect(editor().value).toBe("my draft");
});

const save = () => [...container.querySelectorAll("button")].find((b) => b.textContent === "Save")!;
async function botWrites(text: string) {
  api.get.mockResolvedValue(skill(text));
  await act(async () => spaceChanged("capabilities", client));
  await act(flush);
}

it("follows a bot's edit while untouched, and asks before typed text replaces it", async () => {
  await botWrites("three");
  expect(editor().value).toBe("three");
  await write("my draft");
  await botWrites("four");
  expect(editor().value).toBe("my draft");
  expect(container.textContent).toContain("This skill has a newer version");
  expect(save().disabled).toBe(true);
  await press("Keep my text");
  api.update.mockResolvedValue(skill("my draft"));
  await press("Save");
  expect(api.update.mock.calls[0]?.[0]).toEqual({
    skillId: "skill-1",
    content: "my draft",
    expectedContent: "four",
  });
});

it("forgets typed text that someone else saved", async () => {
  await write("same words");
  await botWrites("same words");
  await botWrites("newer");
  expect(editor().value).toBe("newer");
  expect(container.textContent).not.toContain("newer version");
});

it("settles a save refused for a newer text, keeping what was typed until then", async () => {
  await write("my draft");
  api.get.mockResolvedValue(skill("three"));
  api.update.mockRejectedValue(new Error("changed"));
  await press("Save");
  expect(api.update.mock.calls[0]?.[0]).toMatchObject({ expectedContent: "two" });
  expect(editor().value).toBe("my draft");
  await press("Use newer version");
  expect(editor().value).toBe("three");
  expect(container.textContent).not.toContain("Could not save skill");
});

it("treats a save whose answer was lost as saved, also when the server tidied its text", async () => {
  await write("my draft");
  api.update.mockImplementationOnce(async () => {
    api.get.mockResolvedValue(skill("my draft\n"));
    throw new Error("connection lost");
  });
  api.update.mockResolvedValue(skill("my draft\n"));
  await press("Save");
  expect(api.update).toHaveBeenCalledTimes(2);
  expect(editor()).toBeNull();
  expect(container.textContent).not.toMatch(/Could not save skill|newer version/);
});

it("offers to retry a history that could not load, and names its skill", async () => {
  api.history.mockRejectedValueOnce(new Error(""));
  await press("See edit history");
  expect(container.textContent).toContain("Could not load changes");
  expect(container.textContent).toContain("weekly-review");
  await press("Retry");
  expect(container.textContent).toContain("2 changed lines not shown");
});

it("says a skill is gone when it is deleted while its history is open", async () => {
  await press("See edit history");
  const gone = Object.assign(new Error("Resource not found"), { code: "NOT_FOUND" });
  api.get.mockRejectedValue(gone);
  api.history.mockRejectedValue(gone);
  await act(async () => spaceChanged("capabilities", client));
  await act(flush);
  expect(container.textContent).toContain("This skill no longer exists");
  expect(container.textContent).not.toMatch(/Roll back|Retry|Resource not found/);
});

it("says that an added file is empty", async () => {
  api.history.mockResolvedValue([{ ...edit, path: "references/a.md", lines: [] }]);
  await press("See edit history");
  expect(container.textContent).toContain("Empty file");
});

it("closes untouched text that could not be reloaded after its history, and keeps unsaved text", async () => {
  await press("See edit history");
  api.get.mockRejectedValue(new Error("offline"));
  await press("Back");
  expect(container.textContent).toContain("Could not load skill");
  expect(editor()).toBeNull();

  api.get.mockResolvedValue(skill("two"));
  await press("weekly-review");
  await write("my draft");
  await press("See edit history");
  api.get.mockRejectedValue(new Error("offline"));
  await press("Back");
  expect(container.textContent).toContain("Could not load skill");
  expect(editor().value).toBe("my draft");
});

it("brings only untouched text up to date after changing where the skill is available", async () => {
  api.get.mockResolvedValue(skill("three"));
  await press("Change availability");
  expect(editor().value).toBe("three");
  await write("my draft");
  api.get.mockResolvedValue(skill("four"));
  await press("Change availability");
  expect(editor().value).toBe("my draft");
});
