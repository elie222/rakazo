// @vitest-environment ctrl-dom

import { ORPCError } from "@orpc/client";
import type { AgentSkillCatalogEntry } from "@rakazo/contracts";
import { deferred, flush } from "@rakazo/core/test-async";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  list: vi.fn(),
  create: vi.fn(),
  get: vi.fn(),
  lastEdit: vi.fn(async () => null),
}));
const organization = vi.hoisted(() => ({ id: "org-1", role: "member" }));
const memoryApi = vi.hoisted(() => ({
  list: vi.fn(async () => []),
  remove: vi.fn(),
  update: vi.fn(),
  budget: vi.fn(async () => ({
    limitBytes: 32768,
    usedBytes: 0,
    documents: [],
    omitted: [],
  })),
}));
// One space, so no "Available in" choice appears.
vi.mock("../../components/integrations/space-availability", () => ({
  AvailabilityControl: () => null,
  AvailabilityLabel: () => null,
  reachesOtherSpaces: () => false,
  useOwnSpaces: () => [],
}));

vi.mock("../../lib/query/rpc", () => {
  const client = { agentSkills: api, memory: memoryApi };
  return {
    rpc: client,
    rpcForSpace: () => client,
    createSpaceRpc: () => client,
    selectedSpaceId: () => null,
  };
});
vi.mock("../../lib/pages/artifact-open", () => ({ downloadArtifactBytes: vi.fn() }));
vi.mock("@rakazo/ui-web", () => {
  const Container = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    Button: ({ variant: _variant, ...props }: ComponentProps<"button"> & { variant?: string }) => (
      <button {...props} />
    ),
    SectionHeading: ({
      variant: _variant,
      ...props
    }: ComponentProps<"h3"> & { variant?: string }) => <h3 {...props} />,
    Field: Container,
    FieldLabel: ({ htmlFor, children }: ComponentProps<"label">) => (
      <label htmlFor={htmlFor}>{children}</label>
    ),
    FormActions: ({ destructive, children }: { destructive?: ReactNode; children?: ReactNode }) => (
      <div>
        {destructive}
        {children}
      </div>
    ),
    Checkbox: ({
      onCheckedChange,
      ...props
    }: ComponentProps<"input"> & { onCheckedChange: (checked: boolean) => void }) => (
      <input
        {...props}
        type="checkbox"
        onChange={(event) => onCheckedChange(event.target.checked)}
      />
    ),
    Textarea: (props: ComponentProps<"textarea">) => <textarea {...props} />,
    Skeleton: Container,
    Tabs: Container,
    TabsList: Container,
    TabsTrigger: Container,
    TabsContent: Container,
    Badge: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  };
});

import { downloadArtifactBytes } from "../../lib/pages/artifact-open";
import { spaceQueries } from "../../lib/query/query";

vi.mock("../../lib/spaces/organizations", () => ({
  useOrganizations: () => ({
    organizations: [organization],
    activeOrganizationId: organization.id,
  }),
}));

import { AgentSkills, KnowledgeSection } from "./KnowledgeSection";

const newClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });
let queryClient = newClient();

afterEach(() => {
  queryClient.clear();
  queryClient = newClient();
});

async function settle() {
  await act(flush);
}

async function show(root: Root, node: ReactNode) {
  await act(async () =>
    root.render(<QueryClientProvider client={queryClient}>{node}</QueryClientProvider>),
  );
  await settle();
}

it("disables skill rows while a completed save is refreshing the catalog", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const skill = {
    id: "skill-fixture",
    name: "greeting",
    description: "Greet politely",
    content: "Hello",
  };
  const refresh = deferred<(typeof skill)[]>();
  api.list.mockResolvedValueOnce([skill]).mockReturnValueOnce(refresh.promise);
  api.create.mockResolvedValue(skill);
  api.get.mockResolvedValue(skill);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const button = (text: string) => {
    const found = [...container.querySelectorAll("button")].find((entry) =>
      entry.textContent?.includes(text),
    );
    if (!found) throw new Error(`Missing button: ${text}`);
    return found;
  };
  try {
    await show(root, <AgentSkills />);
    await act(async () => button("New skill").click());
    await act(async () => button("Save").click());
    expect(api.create).toHaveBeenCalledOnce();
    expect(api.list).toHaveBeenCalledTimes(2);
    expect(button("greeting").disabled).toBe(true);
    await act(async () => button("greeting").click());
    expect(api.get).not.toHaveBeenCalled();
    await act(async () => refresh.resolve([skill]));
    expect(button("greeting").disabled).toBe(false);
    await act(async () => button("greeting").click());
    expect(container.querySelector("textarea")?.value).toBe("Hello");
  } finally {
    await act(async () => {
      refresh.resolve([skill]);
      root.unmount();
    });
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("submits the chosen shared scope after losing management permission", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  organization.role = "admin";
  api.list.mockResolvedValue([]);
  api.create.mockRejectedValue(
    new ORPCError("BAD_REQUEST", { message: "A skill with that name already exists." }),
  );
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const button = (name: string) =>
    [...container.querySelectorAll("button")].find((entry) => entry.textContent === name)!;
  try {
    await show(root, <AgentSkills />);
    await act(async () => button("New skill").click());
    await act(async () =>
      container.querySelector<HTMLInputElement>("input[type=checkbox]")!.click(),
    );
    organization.role = "member";
    await show(root, <AgentSkills />);
    await act(async () => button("Save").click());
    expect(api.create).toHaveBeenLastCalledWith({
      content: expect.stringContaining("name: my-skill"),
      organization: true,
    });
    expect(container.textContent).toContain("A skill with that name already exists.");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  }
});

it("badges built-in skills and leaves plugin skills to their plugin", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const catalog: AgentSkillCatalogEntry[] = [
    {
      id: "builtin:Grill Me",
      name: "Grill Me",
      description: "Interview me relentlessly about a plan or design until we align.",
      source: "builtin",
      readOnly: true,
    },
    {
      id: "plugin:mail",
      name: "Triage mail",
      description: "Sort the inbox",
      source: "plugin",
      readOnly: true,
    },
    {
      id: "user-1",
      name: "greeting",
      description: "Greet politely",
      source: "user",
      readOnly: false,
    },
  ];
  api.list.mockReset();
  api.get.mockReset();
  api.list.mockResolvedValueOnce(catalog);
  api.get.mockImplementation(async ({ skillId }: { skillId: string }) => {
    const entry = catalog.find((skill) => skill.id === skillId);
    if (!entry) throw new Error(`Missing skill: ${skillId}`);
    return { ...entry, content: "Steps", createdAt: "", updatedAt: "" };
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const button = (text: string) => {
    const found = [...container.querySelectorAll("button")].find((entry) =>
      entry.textContent?.includes(text),
    );
    if (!found) throw new Error(`Missing button: ${text}`);
    return found;
  };
  try {
    await show(root, <AgentSkills />);
    expect(button("Grill Me").textContent).toContain("Built-in");
    // Plugin skills are listed by their plugin in the Skills dialog, not one by one here.
    expect(container.textContent).not.toContain("Triage mail");
    expect(button("greeting").textContent).not.toContain("Built-in");
    expect(button("greeting").textContent).not.toContain("Plugin");
    await act(async () => button("Grill Me").click());
    expect(container.querySelector("textarea")?.readOnly).toBe(true);
    expect(container.textContent).toContain("Built-in");
    expect(button("Close")).toBeTruthy();
    expect(button("Remove")).toBeTruthy();
    expect(container.textContent).not.toContain("Save");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("deletes a bot memory document after confirmation but never MEMORY.md", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const doc = (id: string, path: string) => ({
    id,
    scope: "bot" as const,
    botId: "bot-fixture",
    path,
    content: `# ${path}`,
    revision: 1,
    updatedAt: "",
  });
  api.list.mockReset();
  api.list.mockResolvedValue([]);
  memoryApi.list.mockResolvedValueOnce([
    doc("memory-index", "MEMORY.md"),
    doc("memory-project", "projects/retired.md"),
  ] as never);
  memoryApi.remove.mockResolvedValue({ ok: true });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const button = (text: string) => {
    const found = [...container.querySelectorAll("button")].find((entry) =>
      entry.textContent?.includes(text),
    );
    if (!found) throw new Error(`Missing button: ${text}`);
    return found;
  };
  try {
    await show(root, <KnowledgeSection botId="bot-fixture" />);
    await act(async () => button("Main memory").click());
    expect(container.textContent).not.toContain("Delete");
    await act(async () => button("projects/retired").click());
    await act(async () => button("Delete").click());
    expect(memoryApi.remove).not.toHaveBeenCalled();
    memoryApi.list.mockResolvedValueOnce([doc("memory-index", "MEMORY.md")] as never);
    await act(async () => button("Confirm delete").click());
    await settle();
    expect(memoryApi.remove).toHaveBeenCalledWith({ documentId: "memory-project" });
    expect(memoryApi.list).toHaveBeenCalledTimes(2);
    expect(container.textContent).not.toContain("projects/retired");
    expect(container.textContent).toContain("Main memory");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("downloads only each row’s saved markdown with its own filename", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const doc = {
    id: "memory-fixture",
    scope: "bot",
    botId: "bot-fixture",
    path: "MEMORY.md",
    content: "Fixture memory",
    revision: 1,
    updatedAt: "",
  };
  memoryApi.list
    .mockReset()
    .mockResolvedValue([
      doc,
      { ...doc, id: "other-fixture", path: "projects/notes.md", content: "Other document" },
    ] as never);
  api.list.mockResolvedValue([]);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await show(root, <KnowledgeSection botId="bot-fixture" />);
    const download = container.querySelector<HTMLButtonElement>('[aria-label="Download"]')!;
    expect(download).not.toBeNull();
    expect(download.parentElement?.textContent).toContain("Main memory");
    memoryApi.list.mockResolvedValueOnce([
      { ...doc, content: "Latest saved memory", revision: 2 },
      { ...doc, id: "other-fixture", path: "projects/notes.md", content: "Other document" },
    ] as never);
    await act(async () => download.click());
    expect(memoryApi.list).toHaveBeenCalledTimes(2);
    expect(downloadArtifactBytes).toHaveBeenLastCalledWith(
      "MEMORY.md",
      "text/markdown",
      new TextEncoder().encode("Latest saved memory"),
    );
    const downloads = container.querySelectorAll<HTMLButtonElement>('[aria-label="Download"]');
    await act(async () => downloads[1]!.click());
    expect(downloadArtifactBytes).toHaveBeenLastCalledWith(
      "notes.md",
      "text/markdown",
      new TextEncoder().encode("Other document"),
    );
    expect(container.querySelector("h3")?.textContent).toBe("Memory");
    expect(container.querySelector("textarea")).toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("hides empty bot memory and limits long lists to five documents", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    memoryApi.list.mockReset().mockResolvedValueOnce([]);
    await show(root, <KnowledgeSection key="empty" botId="fixture" />);
    expect(host.textContent).toBe("");
    memoryApi.list.mockResolvedValueOnce(
      Array.from({ length: 7 }, (_, i) => ({
        id: `doc-${i}`,
        path: `notes/${i}.md`,
        content: "Fixture",
        revision: 1,
        scope: "bot",
        botId: "fixture",
        updatedAt: "",
      })) as never,
    );
    await show(root, <KnowledgeSection key="busy" botId="fixture" />);
    expect(host.textContent).not.toContain("notes/6.md");
    await act(async () =>
      [...host.querySelectorAll("button")]
        .find((node) => node.textContent === "Show more")!
        .click(),
    );
    expect(host.textContent).toContain("notes/6");
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it.each([" \n", "# Fixture\n\n"])("hides empty memory: %j", async (content) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  memoryApi.list.mockResolvedValueOnce([{ id: "empty", path: "MEMORY.md", content }] as never);
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await show(root, <KnowledgeSection botId="fixture" />);
    expect(host.textContent).not.toContain("Memory");
    expect(host.textContent).not.toContain("MEMORY.md");
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("keeps the last cleared memory document available to reopen in the session", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const doc = { id: "memory", path: "MEMORY.md", content: "Saved memory", revision: 1 };
  memoryApi.list.mockReset().mockResolvedValueOnce([doc] as never);
  memoryApi.update.mockResolvedValueOnce({ ...doc, content: "", revision: 2 });
  const host = document.createElement("div");
  const root = createRoot(host);
  const button = (text: string) =>
    [...host.querySelectorAll("button")].find((node) => node.textContent === text)!;
  try {
    await show(root, <KnowledgeSection botId="fixture" />);
    await act(async () => button("Main memory").click());
    await act(async () => {
      const field = host.querySelector("textarea")!;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, "");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    memoryApi.list.mockResolvedValueOnce([{ ...doc, content: "", revision: 2 }] as never);
    await act(async () => button("Save").click());
    await settle();
    expect(memoryApi.update).toHaveBeenCalledWith({
      documentId: "memory",
      content: "",
      expectedRevision: 1,
    });
    expect(host.textContent).toContain("Main memory");
    await act(async () => button("Main memory").click());
    expect(host.querySelector("textarea")?.value).toBe("");
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it.each(["missing", "failed"])(
  "does not export cached memory when the current read is %s",
  async (result) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const doc = { id: "memory", path: "MEMORY.md", content: "Cached memory", revision: 1 };
    memoryApi.list.mockReset().mockResolvedValueOnce([doc] as never);
    vi.mocked(downloadArtifactBytes).mockClear();
    const host = document.createElement("div");
    const root = createRoot(host);
    try {
      await show(root, <KnowledgeSection botId="fixture" />);
      if (result === "missing") memoryApi.list.mockResolvedValueOnce([]);
      else memoryApi.list.mockRejectedValueOnce(new Error("offline"));
      await act(async () =>
        host.querySelector<HTMLButtonElement>('[aria-label="Download"]')!.click(),
      );
      expect(downloadArtifactBytes).not.toHaveBeenCalled();
      expect(host.textContent).toContain("Could not load");
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  },
);

it("opens skills from the composer's cached list and saves back into it", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const entry = (id: string, name: string): AgentSkillCatalogEntry => ({
    id,
    name,
    description: "",
    source: "user",
    readOnly: false,
  });
  const sharedKey = spaceQueries(null, null).agentSkills.list.queryKey();
  queryClient.setQueryData(sharedKey, [entry("cached", "cached-skill")]);
  const resolveRead = deferred<AgentSkillCatalogEntry[]>();
  api.list
    .mockReset()
    .mockImplementationOnce(() => resolveRead.promise)
    .mockResolvedValueOnce([entry("cached", "cached-skill"), entry("new", "new-skill")]);
  api.create.mockReset().mockResolvedValue(entry("new", "new-skill"));
  const host = document.createElement("div");
  const root = createRoot(host);
  const button = (text: string) =>
    [...host.querySelectorAll("button")].find((node) => node.textContent?.includes(text));
  try {
    await show(root, <AgentSkills />);
    expect(button("cached-skill")).toBeTruthy();
    expect(api.list).toHaveBeenCalledTimes(1);
    await act(async () => button("New skill")!.click());
    await act(async () => button("Save")!.click());
    await settle();
    await act(async () => resolveRead.resolve([entry("cached", "cached-skill")]));
    await settle();
    expect(button("new-skill")).toBeTruthy();
    expect(queryClient.getQueryData(sharedKey)?.map((skill) => skill.id)).toEqual([
      "cached",
      "new",
    ]);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("says how much memory no longer reaches the bot", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    memoryApi.list.mockReset().mockResolvedValue([
      {
        id: "doc-1",
        path: "MEMORY.md",
        content: "Fixture memory",
        revision: 1,
        scope: "bot",
        botId: "fixture",
        updatedAt: "",
      },
    ] as never);
    memoryApi.budget.mockResolvedValue({
      limitBytes: 32768,
      usedBytes: 32768,
      documents: [
        {
          scope: "bot",
          path: "MEMORY.md",
          revision: 1,
          totalBytes: 40960,
          includedBytes: 30720,
          truncated: true,
        },
      ],
      omitted: [
        {
          scope: "bot",
          path: "notes/old.md",
          revision: 1,
          totalBytes: 10240,
          includedBytes: 0,
          truncated: false,
        },
      ],
    } as never);

    await show(root, <KnowledgeSection botId="fixture" />);

    expect(host.textContent).toContain("About 20 KB of memory no longer reaches the bot.");
  } finally {
    memoryApi.budget.mockReset().mockResolvedValue({
      limitBytes: 32768,
      usedBytes: 0,
      documents: [],
      omitted: [],
    });
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

async function openMemory() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const doc = { id: "memory", path: "notes/plan.md", content: "Saved", revision: 1 };
  memoryApi.list.mockReset().mockResolvedValue([doc] as never);
  memoryApi.update.mockReset();
  memoryApi.remove.mockReset();
  memoryApi.budget.mockClear();
  const host = document.createElement("div");
  const root = createRoot(host);
  const button = (text: string) =>
    [...host.querySelectorAll("button")].find((node) => node.textContent === text)!;
  await show(root, <KnowledgeSection botId="fixture" />);
  await act(async () => button("notes/plan").click());
  await act(async () => {
    const field = host.querySelector("textarea")!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      field,
      "Edited",
    );
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return {
    doc,
    host,
    button,
    async cleanup() {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    },
  };
}

it("saves a memory document once, holds the editor meanwhile, then reads the list and budget again", async () => {
  const memory = await openMemory();
  try {
    const saving = deferred<object>();
    memoryApi.update.mockReturnValue(saving.promise);
    await act(async () => {
      memory.button("Save").click();
      memory.button("Save").click();
    });
    expect(memoryApi.update).toHaveBeenCalledTimes(1);
    expect(memory.host.querySelector("textarea")?.disabled).toBe(true);
    expect(memory.button("Cancel").disabled).toBe(true);
    expect(memory.button("notes/plan").disabled).toBe(true);

    const reads = [memoryApi.list.mock.calls.length, memoryApi.budget.mock.calls.length];
    const saved = { ...memory.doc, content: "Edited", revision: 2 };
    memoryApi.list.mockResolvedValue([saved] as never);
    await act(async () => saving.resolve(saved));
    await settle();
    expect(memoryApi.list).toHaveBeenCalledTimes(reads[0]! + 1);
    expect(memoryApi.budget).toHaveBeenCalledTimes(reads[1]! + 1);
    expect(memory.host.querySelector("textarea")).toBeNull();
    expect(memory.button("notes/plan").disabled).toBe(false);
  } finally {
    await memory.cleanup();
  }
});

it("says when a memory document was not saved or removed, and offers the editor again", async () => {
  const memory = await openMemory();
  try {
    memoryApi.update.mockRejectedValue(new Error("offline"));
    await act(async () => memory.button("Save").click());
    await settle();
    expect(memory.host.textContent).toContain("Could not save");
    expect(memory.host.querySelector("textarea")?.disabled).toBe(false);
    expect(memory.host.querySelector("textarea")?.value).toBe("Edited");

    memoryApi.remove.mockRejectedValue(new Error("offline"));
    await act(async () => memory.button("Delete").click());
    await act(async () => memory.button("Confirm delete").click());
    await settle();
    expect(memory.host.textContent).toContain("Could not remove");
    expect(memory.host.textContent).not.toContain("Could not save");
    expect(memory.button("Confirm delete").disabled).toBe(false);
    expect(memoryApi.list).toHaveBeenCalledTimes(1);
  } finally {
    await memory.cleanup();
  }
});

it("says a document changed elsewhere instead of failing the save, and reads the latest", async () => {
  const memory = await openMemory();
  try {
    memoryApi.update.mockRejectedValue(new ORPCError("CONFLICT", { message: "Changed" }));
    memoryApi.list.mockResolvedValue([{ ...memory.doc, content: "Theirs", revision: 2 }] as never);
    await act(async () => memory.button("Save").click());
    await settle();
    expect(memory.host.textContent).toContain("Document changed. Reopen to edit");
    expect(memory.host.textContent).not.toContain("Could not save");
    expect(memoryApi.list).toHaveBeenCalledTimes(2);
    expect(memory.host.querySelector("textarea")?.value).toBe("Edited");
    expect(memory.button("Save").disabled).toBe(true);
  } finally {
    await memory.cleanup();
  }
});

it("lets a member edit their private memory but only read a private bot's memory", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const doc = (id: string, scope: "bot" | "member", path: string) => ({
    id,
    scope,
    botId: "bot-fixture",
    path,
    content: `# ${path}`,
    revision: 1,
    updatedAt: "",
  });
  api.list.mockReset();
  api.list.mockResolvedValue([]);
  memoryApi.list.mockImplementation((async (input: { scope: string }) =>
    input.scope === "member"
      ? [doc("mine", "member", "notes/mine.md")]
      : [doc("shared", "bot", "projects/shared.md")]) as never);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const buttons = () => [...container.querySelectorAll("button")].map((b) => b.textContent);
  const open = async (text: string) => {
    const found = [...container.querySelectorAll("button")].find((b) => b.textContent === text);
    if (!found) throw new Error(`Missing button: ${text}`);
    await act(async () => found.click());
  };
  try {
    await show(
      root,
      <KnowledgeSection botId="bot-fixture" privateChats canEditBotMemory={false} />,
    );
    expect(container.textContent).toContain("Your private memory");
    expect(container.textContent).toContain("Bot memory");
    await open("projects/shared");
    expect(container.querySelector("textarea")?.readOnly).toBe(true);
    expect(buttons()).not.toContain("Save");
    expect(buttons()).not.toContain("Delete");
    await open("projects/shared");
    await open("notes/mine");
    expect(container.querySelector("textarea")?.readOnly).toBe(false);
    expect(buttons()).toContain("Save");
    expect(buttons()).toContain("Delete");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    memoryApi.list.mockReset();
    memoryApi.list.mockResolvedValue([]);
    vi.unstubAllGlobals();
  }
});

it("refreshes an untouched memory editor and retires confirmation for the old revision", async () => {
  const memory = await openMemory();
  try {
    await act(async () => memory.button("Cancel").click());
    await act(async () => memory.button("notes/plan").click());
    await act(async () => memory.button("Delete").click());
    const latest = { ...memory.doc, content: "New plan", revision: 2 };
    memoryApi.list.mockResolvedValue([latest] as never);
    const download = memory.host.querySelector<HTMLButtonElement>('[aria-label="Download"]')!;
    await act(async () => download.click());
    await settle();
    expect(memory.host.querySelector("textarea")?.value).toBe(latest.content);
    expect(memory.button("Save").disabled).toBe(true);
    await act(async () => memory.button("Delete").click());
    expect(memoryApi.remove).not.toHaveBeenCalled();
  } finally {
    await memory.cleanup();
  }
});

it("keeps a memory draft but blocks deletion when a refresh reveals a newer revision", async () => {
  const memory = await openMemory();
  try {
    await act(async () => memory.button("Delete").click());
    memoryApi.list.mockResolvedValue([
      { ...memory.doc, content: "New plan", revision: 2 },
    ] as never);
    const download = memory.host.querySelector<HTMLButtonElement>('[aria-label="Download"]')!;
    await act(async () => download.click());
    await settle();
    expect(memory.host.querySelector("textarea")?.value).toBe("Edited");
    expect(memory.host.textContent).not.toContain("Confirm delete");
    expect(memory.button("Delete").disabled).toBe(true);
    expect(memory.button("Save").disabled).toBe(true);
    await act(async () => memory.button("Cancel").click());
    await act(async () => memory.button("notes/plan").click());
    expect(memory.host.querySelector("textarea")?.value).toBe("New plan");
    expect(memory.button("Delete").disabled).toBe(false);
  } finally {
    await memory.cleanup();
  }
});
