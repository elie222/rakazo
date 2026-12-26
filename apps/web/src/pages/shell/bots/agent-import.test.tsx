// @vitest-environment jsdom

import { i18n } from "@lingui/core";
import type { AgentImportPlan, Bot } from "@rakazo/contracts";
import type * as Core from "@rakazo/core";
import type { Deferred } from "@rakazo/core/test-async";
import { deferred } from "@rakazo/core/test-async";
import { QueryClient } from "@tanstack/react-query";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { AGENT_DOCUMENT_MAX_BYTES } from "../../../lib/bots/agent-document";
import { createQueryRoot } from "../../../lib/query/query-root.test-support";

const importPreview = vi.fn();
const importCreate = vi.fn();
const importMany = vi.fn();
const importGroups = vi.fn();
vi.mock("../../../lib/query/rpc", () => {
  const rpc = {
    bots: {
      importPreview: (input: unknown) => importPreview(input),
      importCreate: (input: unknown) => importCreate(input),
      importMany: (input: unknown) => importMany(input),
      importGroups: (input: unknown) => importGroups(input),
    },
  };
  return { rpc, rpcForSpace: () => rpc, createSpaceRpc: () => rpc, selectedSpaceId: () => null };
});

vi.mock("@rakazo/core", async (importOriginal) => ({
  ...(await importOriginal<typeof Core>()),
  openAgentImportArchive: (bytes: Uint8Array) => {
    const content = bytes[0] === 1 ? "First" : "Second";
    return {
      paths: [".openclaw/workspace/SOUL.md"],
      read: () => content,
      size: () => content.length,
    };
  },
}));

import { AgentImportForm } from "./agent-import";

let root: ReturnType<typeof createQueryRoot> | null = null;
let container: HTMLDivElement | null = null;

function press(label: string) {
  return act(async () =>
    [...container!.querySelectorAll("button")]
      .find(
        (item) =>
          item.textContent === label ||
          item.getAttribute("aria-label") === label ||
          // A card's name follows its hidden initial.
          item.lastElementChild?.textContent === label,
      )!
      .click(),
  );
}

/** Opens the import on its first step, then picks where the agent comes from. */
async function open(origin: string, form = <AgentImportForm onClose={noop} onCreated={noop} />) {
  container = document.createElement("div");
  document.body.append(container);
  root = createQueryRoot(container, new QueryClient());
  await act(async () => {
    root!.render(form);
  });
  await press(origin);
}

function noop() {}

function field<T extends Element>(selector: string) {
  return container!.querySelector<T>(selector)!;
}

beforeEach(() => {
  importPreview.mockReset();
  importCreate.mockReset();
  importMany.mockReset();
  importGroups.mockReset();
  i18n.load("en", {});
  i18n.activate("en");
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  window.matchMedia ??= (() => ({
    matches: true,
    addEventListener() {},
    removeEventListener() {},
  })) as unknown as typeof window.matchMedia;
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

describe("choosing backups while a file is being read", () => {
  function backup(read: Promise<ArrayBuffer>) {
    const file = new File(["backup"], "backup.zip", { type: "application/zip" });
    Object.defineProperty(file, "arrayBuffer", { value: () => read });
    return file;
  }

  async function render() {
    importPreview.mockImplementation(async ({ files }: { files: { content: string }[] }) => ({
      ...plan,
      suggestedName: files[0]?.content,
    }));
    await open("OpenClaw");
    return field<HTMLInputElement>('[data-testid="agent-import-archive"]');
  }

  async function documentInput() {
    await press("Back");
    await press("Another assistant");
    return field<HTMLInputElement>('[data-testid="agent-import-document"]');
  }

  async function select(input: HTMLInputElement, file?: File) {
    await act(async () => {
      Object.defineProperty(input, "files", { configurable: true, value: file ? [file] : [] });
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
  }

  function names() {
    return [...container!.querySelectorAll("input")].map((input) => input.value);
  }

  it("keeps the newer preview when an older backup finishes later", async () => {
    const first = deferred<ArrayBuffer>();
    const second = deferred<ArrayBuffer>();
    const input = await render();
    await select(input, backup(first.promise));
    await select(input, backup(second.promise));
    await act(async () => second.resolve(new Uint8Array([2]).buffer));
    expect(names()).toContain("Second");

    await act(async () => first.resolve(new Uint8Array([1]).buffer));
    expect(names()).toContain("Second");
    expect(names()).not.toContain("First");
    expect(importPreview).toHaveBeenCalledTimes(1);
  });

  it("does not show a late failure over the newer preview", async () => {
    const first = deferred<ArrayBuffer>();
    const input = await render();
    await select(input, backup(first.promise));
    await select(input, backup(Promise.resolve(new Uint8Array([2]).buffer)));
    expect(names()).toContain("Second");

    await act(async () => first.reject(new Error("read failed")));
    expect(names()).toContain("Second");
    expect(container!.querySelector('[role="alert"]')).toBeNull();
  });

  it("keeps a document selected while an older backup is still reading", async () => {
    const first = deferred<ArrayBuffer>();
    const archive = await render();
    await select(archive, backup(first.promise));
    const documentFile = new File(["Document"], "agent.md", { type: "text/markdown" });
    Object.defineProperty(documentFile, "text", { value: async () => "Document" });
    await select(await documentInput(), documentFile);
    expect(names()).toContain("Document");

    await act(async () => first.resolve(new Uint8Array([1]).buffer));
    expect(names()).toContain("Document");
    expect(names()).not.toContain("First");
    expect(importPreview).toHaveBeenCalledTimes(1);
  });

  it("keeps a backup selected while an older document is still reading", async () => {
    const documentRead = deferred<string>();
    await render();
    const documentFile = new File(["Document"], "agent.md", { type: "text/markdown" });
    Object.defineProperty(documentFile, "text", { value: () => documentRead.promise });
    await select(await documentInput(), documentFile);
    await press("Back");
    await press("OpenClaw");
    await select(
      field<HTMLInputElement>('[data-testid="agent-import-archive"]'),
      backup(Promise.resolve(new Uint8Array([2]).buffer)),
    );
    expect(names()).toContain("Second");

    await act(async () => documentRead.resolve("Document"));
    expect(names()).toContain("Second");
    expect(names()).not.toContain("Document");
    expect(importPreview).toHaveBeenCalledTimes(1);
  });

  it("reports an oversized document and releases busy state while an older preview is pending", async () => {
    const finishPreview = deferred<AgentImportPlan>();
    const archive = await render();
    importPreview.mockReturnValueOnce(finishPreview.promise);
    await select(archive, backup(Promise.resolve(new Uint8Array([1]).buffer)));
    const button = (label: string) =>
      [...container!.querySelectorAll("button")].find((item) => item.textContent === label)!;
    expect(button("Choose backup").disabled).toBe(true);

    const documentFile = new File([], "large.md", { type: "text/markdown" });
    Object.defineProperty(documentFile, "size", { value: AGENT_DOCUMENT_MAX_BYTES + 1 });
    await select(await documentInput(), documentFile);
    expect(container!.querySelector('[role="alert"]')?.textContent).toContain(
      "These files are too large to import.",
    );
    expect(button("Choose file").disabled).toBe(false);

    await act(async () => finishPreview.resolve({ ...plan, suggestedName: "First" }));
    expect(container!.querySelector('[role="alert"]')?.textContent).toContain(
      "These files are too large to import.",
    );
    expect(container!.querySelector('[data-testid="agent-import-preview"]')).toBeNull();
    expect(button("Choose file").disabled).toBe(false);
  });

  it("discards a pending backup when the native file picker is cancelled", async () => {
    const first = deferred<ArrayBuffer>();
    const input = await render();
    await select(input, backup(first.promise));
    await act(async () => {
      input.dispatchEvent(new Event("cancel", { bubbles: true }));
    });
    await act(async () => first.resolve(new Uint8Array([1]).buffer));
    expect(importPreview).not.toHaveBeenCalled();
    expect(container!.querySelector('[data-testid="agent-import-files"]')).not.toBeNull();
  });

  it("discards a pending backup when the selection is cleared", async () => {
    const first = deferred<ArrayBuffer>();
    const input = await render();
    await select(input, backup(first.promise));
    await select(input);
    await act(async () => first.resolve(new Uint8Array([1]).buffer));
    expect(importPreview).not.toHaveBeenCalled();
    expect(container!.querySelector('[data-testid="agent-import-files"]')).not.toBeNull();
  });

  it.each(["Back", "Close"])("discards a pending backup on %s", async (label) => {
    const first = deferred<ArrayBuffer>();
    const input = await render();
    await select(input, backup(first.promise));
    const button = container!.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
    await act(async () => button.click());
    await act(async () => first.resolve(new Uint8Array([1]).buffer));
    expect(importPreview).not.toHaveBeenCalled();
  });

  it("discards a pending backup on unmount", async () => {
    const first = deferred<ArrayBuffer>();
    const input = await render();
    await select(input, backup(first.promise));
    await act(async () => root!.unmount());
    root = null;
    await act(async () => first.resolve(new Uint8Array([1]).buffer));
    expect(importPreview).not.toHaveBeenCalled();
  });

  it("shows the current backup read failure", async () => {
    const current = deferred<ArrayBuffer>();
    const input = await render();
    await select(input, backup(current.promise));
    await act(async () => current.reject(new Error("read failed")));
    expect(container!.querySelector('[role="alert"]')?.textContent).toContain(
      "Could not read these files",
    );
    expect(importPreview).not.toHaveBeenCalled();
  });
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

/** What the server returns for a document with a pasted key in its memory. */
const plan: AgentImportPlan = {
  source: "document",
  suggestedName: "Pebble",
  suggestedDescription: "",
  instructions: [
    {
      id: "instructions:Instructions",
      title: "Instructions",
      content: "Be brief.",
      role: "working",
      stock: false,
      mentions: [],
    },
  ],
  memory: [
    {
      id: "memory:notes",
      title: "notes",
      content: "My key is in here.",
      path: "notes.md",
      spacePath: "notes.md",
      stock: false,
      containsKey: true,
    },
  ],
  skills: [],
  model: null,
  mcpServers: [],
  routines: [],
  apiKeys: [],
  leftovers: [],
  workspaceFiles: [],
  skipped: [],
};

describe("an item whose text looks like it contains a key", () => {
  it("starts unticked, says so, and can still be ticked", async () => {
    importPreview.mockResolvedValue(plan);
    await open("Another assistant");
    const reply = field<HTMLTextAreaElement>('[data-testid="agent-import-another"] textarea');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
        reply,
        "# Instructions\nBe brief.\n",
      );
      reply.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await press("Continue");

    const box = (label: string) =>
      container!.querySelector<HTMLElement>(`[role="checkbox"][aria-label="${label}"]`)!;
    const memory = container!.querySelector('[data-testid="agent-import-memory"]')!;
    expect(memory.textContent).toContain("Looks like it contains a key");
    expect(box("notes").getAttribute("aria-checked")).toBe("false");
    // Everything else keeps its usual default, in a row that starts closed.
    expect(box("Instructions")).toBeNull();
    await press("Instructions");
    expect(box("Instructions").getAttribute("aria-checked")).toBe("true");

    await act(async () => box("notes").click());
    expect(box("notes").getAttribute("aria-checked")).toBe("true");
  });

  it("names a routine model that cannot be used", async () => {
    importPreview.mockResolvedValue({
      ...plan,
      routines: [
        {
          id: "routine:a",
          title: "Morning",
          content: "0 9 * * *\n\nHi",
          warnings: ["dropped_settings"],
          status: { kind: "needs_setup", needs: [{ kind: "turn_on" }] },
          model: {
            id: "model",
            title: "openrouter/cheap-model",
            provider: "openrouter",
            modelId: "cheap-model",
            status: "needs_key",
          },
        },
      ],
    } satisfies AgentImportPlan);
    await open("Another assistant");
    const reply = field<HTMLTextAreaElement>('[data-testid="agent-import-another"] textarea');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
        reply,
        "# Instructions\nBe brief.\n",
      );
      reply.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await press("Continue");
    expect(container!.textContent).toContain(
      "Model openrouter/cheap-model is unavailable; this routine will use the bot model.",
    );
  });

  it("does not call a routine model unavailable while its provider key is ticked", async () => {
    importPreview.mockResolvedValue({
      ...plan,
      apiKeys: [{ id: "key:openrouter", title: "OpenRouter", provider: "openrouter" }],
      routines: [
        {
          id: "routine:a",
          title: "Morning",
          content: "0 9 * * *\n\nHi",
          warnings: [],
          status: { kind: "needs_setup", needs: [{ kind: "turn_on" }] },
          model: {
            id: "model",
            title: "openrouter/anthropic/claude-sonnet-4.6",
            provider: "openrouter",
            modelId: "anthropic/claude-sonnet-4.6",
            status: "needs_key",
          },
        },
      ],
    } satisfies AgentImportPlan);
    await open("Another assistant");
    const reply = field<HTMLTextAreaElement>('[data-testid="agent-import-another"] textarea');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
        reply,
        "# Instructions\nBe brief.\n",
      );
      reply.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await press("Continue");
    const routines = container!.querySelector('[data-testid="agent-import-routines"]')!;
    await act(async () => (routines.querySelector("button") as HTMLButtonElement).click());
    expect(routines.textContent).not.toContain("unavailable");
  });

  it("opens Routines when a ticked provider key is unticked", async () => {
    importPreview.mockResolvedValue({
      ...plan,
      apiKeys: [{ id: "key:openrouter", title: "OpenRouter", provider: "openrouter" }],
      routines: [
        {
          id: "routine:a",
          title: "Morning",
          content: "0 9 * * *\n\nHi",
          warnings: [],
          status: { kind: "needs_setup", needs: [{ kind: "turn_on" }] },
          model: {
            id: "model",
            title: "openrouter/cheap-model",
            provider: "openrouter",
            modelId: "cheap-model",
            status: "needs_key",
          },
        },
      ],
    } satisfies AgentImportPlan);
    await open("Hermes");
    const input = field<HTMLInputElement>('[data-testid="agent-import-folder"]');
    const files = ["hermes/auth.json", "hermes/config.yaml"].map((path, index) => {
      const content = index === 0 ? '{"credential_pool":{}}' : "model:\n  provider: openrouter\n";
      const file = new File([content], path.split("/").pop()!, { type: "text/plain" });
      Object.defineProperty(file, "webkitRelativePath", { value: path });
      Object.defineProperty(file, "text", { value: async () => content });
      return file;
    });
    await act(async () => {
      Object.defineProperty(input, "files", { configurable: true, value: files });
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const routines = container!.querySelector('[data-testid="agent-import-routines"]')!;
    const trigger = routines.querySelector("button") as HTMLButtonElement;
    // The key is ticked, so the routine's model is usable and the section starts closed.
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(routines.textContent).not.toContain("unavailable");

    const keyBox = container!.querySelector<HTMLElement>(
      '[data-testid="agent-import-keys"] [role="checkbox"][aria-label="OpenRouter"]',
    )!;
    await act(async () => keyBox.click());
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(routines.textContent).toContain(
      "Model openrouter/cheap-model is unavailable; this routine will use the bot model.",
    );

    // Ticking the key again hides the warning (the suppression side).
    await act(async () => keyBox.click());
    expect(routines.textContent).not.toContain("unavailable");

    // Unticking reopens the section, and a manual collapse is left alone while the warning stays.
    await act(async () => keyBox.click());
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    await act(async () => trigger.click());
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    await act(async () => {});
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
  });

  it("never shows a key as a title: a key-looking heading or skill name gets a plain label", async () => {
    // Synthetic, built from parts so no scanner mistakes it for a leak.
    const key = ["sk", "-proj-", "Ab3dE5gH7jK9mN1pQ2rS4tU6vW8xY0zA12345678"].join("");
    importPreview.mockResolvedValue({
      ...plan,
      memory: [{ ...plan.memory[0]!, title: key, content: `## ${key}\nNotes.` }],
      skills: [
        {
          id: "skill:deploy",
          title: key,
          name: key,
          description: `Uses ${key}`,
          content: `---\nname: ${key}\n---\nShip it.\n`,
          warnings: [],
          status: { kind: "ready" },
          containsKey: true,
        },
      ],
    } satisfies AgentImportPlan);
    await open("Another assistant");
    const reply = field<HTMLTextAreaElement>('[data-testid="agent-import-another"] textarea');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
        reply,
        "# Instructions\nBe brief.\n",
      );
      reply.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await press("Continue");
    const labels = [...container!.querySelectorAll("[aria-label]")].map((element) =>
      element.getAttribute("aria-label"),
    );
    expect(labels).toEqual(expect.arrayContaining(["Memory 1", "Skill 1", "Memory for Memory 1"]));
    const memory = container!.querySelector('[data-testid="agent-import-memory"]')!;
    const skills = container!.querySelector('[data-testid="agent-import-skills"]')!;
    for (const section of [memory, skills]) {
      const summary = section.querySelector("ul > li > div > div")!;
      expect(summary.textContent).not.toContain(key);
    }
    expect(labels.join("\n")).not.toContain(key);
  });
});

describe("creating a bot", () => {
  function button(label: string) {
    return [...container!.querySelectorAll("button")].find(
      (item) => item.textContent === label || item.getAttribute("aria-label") === label,
    ) as HTMLButtonElement;
  }

  async function openPreview() {
    importPreview.mockResolvedValue(plan);
    const onClose = vi.fn();
    const onCreated = vi.fn();
    await open("OpenClaw", <AgentImportForm onClose={onClose} onCreated={onCreated} />);
    const archive = field<HTMLInputElement>('[data-testid="agent-import-archive"]');
    const file = new File(["backup"], "backup.zip", { type: "application/zip" });
    Object.defineProperty(file, "arrayBuffer", {
      value: () => Promise.resolve(new Uint8Array([2]).buffer),
    });
    await act(async () => {
      Object.defineProperty(archive, "files", { configurable: true, value: [file] });
      archive.dispatchEvent(new Event("change", { bubbles: true }));
    });
    return { onClose, onCreated };
  }

  it("keeps the preview when Back is pressed while creation is running", async () => {
    const finish = deferred<Bot>();
    importCreate.mockReturnValue(finish.promise);
    const { onClose, onCreated } = await openPreview();
    await act(async () => button("Create").click());
    expect(button("Back").disabled).toBe(true);

    await act(async () => button("Back").click());
    expect(onClose).not.toHaveBeenCalled();
    expect(container!.querySelector('[data-testid="agent-import-preview"]')).not.toBeNull();
    expect(button("Creating…").disabled).toBe(true);

    await act(async () => finish.resolve({ id: "bot-1" } as Bot));
    expect(onCreated).toHaveBeenCalledTimes(1);
    expect(importCreate).toHaveBeenCalledTimes(1);
  });

  it("lets Back leave the preview after creation fails", async () => {
    importCreate.mockRejectedValue(new Error("nope"));
    const { onClose } = await openPreview();
    await act(async () => button("Create").click());
    await act(async () => button("Back").click());
    expect(onClose).not.toHaveBeenCalled();
    expect(container!.querySelector('[data-testid="agent-import-preview"]')).toBeNull();
  });

  it("does not reopen a copy failure that settled during the preview after Back", async () => {
    let refuse!: Deferred;
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: () => {
          refuse = deferred();
          return refuse.promise;
        },
      },
      configurable: true,
    });
    // The selection fallback fails too, so the attempt settles as a failure.
    document.execCommand = vi.fn(() => false);
    onTestFinished(() => {
      Reflect.deleteProperty(document, "execCommand");
      Reflect.deleteProperty(navigator, "clipboard");
    });
    importPreview.mockResolvedValue(plan);
    await open("Another assistant");
    await press("Copy prompt");
    const reply = field<HTMLTextAreaElement>('[data-testid="agent-import-another"] textarea');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
        reply,
        "# Instructions\nBe brief.\n",
      );
      reply.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await press("Continue");
    expect(container!.querySelector('[data-testid="agent-import-preview"]')).not.toBeNull();

    await act(async () => refuse.reject(new Error("denied")));
    await act(async () => button("Back").click());
    expect(container!.querySelector('[data-testid="agent-import-another"]')).not.toBeNull();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });
});

describe("a plain-HTTP LAN server, where crypto.randomUUID is missing", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("previews a pasted document", async () => {
    vi.stubGlobal("crypto", {
      getRandomValues: (bytes: Uint8Array) => {
        bytes.fill(3);
        return bytes;
      },
    });
    importPreview.mockResolvedValue(plan);
    await open("Another assistant");
    const reply = field<HTMLTextAreaElement>('[data-testid="agent-import-another"] textarea');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
        reply,
        "# Instructions\nBe brief.\n",
      );
      reply.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await press("Continue");
    expect(importPreview).toHaveBeenCalledTimes(1);
    expect(container!.querySelector('[data-testid="agent-import-preview"]')).not.toBeNull();
  });
});

describe("a Grok Bot reply with several Bots", () => {
  async function paste() {
    await open(
      "Grok Bot",
      <AgentImportForm onClose={noop} onCreated={(bot) => created.push(bot.name)} />,
    );
    const grok = container!.querySelector('[data-testid="agent-import-grok"]')!;
    const reply = grok.querySelector<HTMLTextAreaElement>("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
        reply,
        JSON.stringify({
          bots: [
            { name: "Bramble", memories: ["A"] },
            { name: "Wren", memories: ["B"] },
            { name: "Finch", memories: ["C"] },
          ],
        }),
      );
      reply.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await press("Continue");
    return grok;
  }
  const created: string[] = [];
  beforeEach(() => {
    created.length = 0;
  });
  const boxes = () => [
    ...container!.querySelectorAll('[data-testid="agent-import-grok-bots"] [role="checkbox"]'),
  ];
  const sent = () =>
    (importMany.mock.calls.at(-1)![0] as { agents: { files: { content: string }[] }[] }).agents.map(
      (agent) =>
        (JSON.parse(agent.files[0]!.content) as { bots: { name: string }[] }).bots[0]!.name,
    );
  const bot = (name: string) => ({ bot: { id: name, name } as Bot });

  it("imports only the ticked Bots in one request, then opens the first", async () => {
    await paste();
    expect(boxes()).toHaveLength(3);
    expect(importPreview).not.toHaveBeenCalled();
    await act(async () => (boxes()[1] as HTMLElement).click());
    importMany.mockResolvedValue([bot("Bramble"), bot("Finch")]);
    await press("Import 2 Bots");
    expect(sent()).toEqual(["Bramble", "Finch"]);
    expect(created).toEqual(["Bramble"]);
  });

  it("keeps the list after a refusal, and imports again only what is left", async () => {
    await paste();
    importMany.mockResolvedValue([bot("Bramble"), { error: "Too long" }, bot("Finch")]);
    await press("Import 3 Bots");
    expect(created).toEqual([]);
    expect(container!.textContent).toContain("Too long");
    expect(boxes()).toHaveLength(1);

    importMany.mockResolvedValue([bot("Wren")]);
    await press("Import 1 Bot");
    expect(sent()).toEqual(["Wren"]);
    expect(created).toEqual(["Bramble"]);
  });

  it("finishes with what was imported once the refused Bots are unticked", async () => {
    await paste();
    importMany.mockResolvedValue([
      bot("Bramble"),
      { error: "Server text", data: { reason: "instructions_too_long" } },
      { error: "Busy" },
    ]);
    await press("Import 3 Bots");
    // The refusal reads as it does for one Bot's import.
    expect(container!.textContent).toContain("Instructions are too long. Untick some files.");
    await act(async () => (boxes()[0] as HTMLElement).click());
    importMany.mockResolvedValue([bot("Finch")]);
    await press("Import 1 Bot");
    // The unticked Bot still says why it was not imported.
    expect(container!.textContent).toContain("Instructions are too long. Untick some files.");
    await press("Done");
    expect(created).toEqual(["Bramble"]);
  });

  it("reviews one Bot on its own, and comes back to the list keeping what was imported", async () => {
    importPreview.mockResolvedValue(plan);
    await paste();
    importMany.mockResolvedValue([bot("Bramble"), { error: "Too long" }, bot("Finch")]);
    await press("Import 3 Bots");
    const key = (importMany.mock.calls[0]![0] as { agents: { importKey: string }[] }).agents[1]!
      .importKey;
    await press("Review Wren");
    expect(importPreview).toHaveBeenCalledTimes(1);
    expect(container!.querySelector('[data-testid="agent-import-preview"]')).not.toBeNull();

    await press("Back");
    expect(boxes()).toHaveLength(1);
    importMany.mockResolvedValue([bot("Wren")]);
    await press("Import 1 Bot");
    expect(
      (importMany.mock.calls[1]![0] as { agents: { importKey: string }[] }).agents[0]!.importKey,
    ).toBe(key);
  });

  it("creates a reviewed Bot under the key its batch used", async () => {
    importPreview.mockResolvedValue(plan);
    await paste();
    importMany.mockRejectedValue(new Error("server down"));
    await press("Import 3 Bots");
    const key = (importMany.mock.calls[0]![0] as { agents: { importKey: string }[] }).agents[1]!
      .importKey;
    await press("Review Wren");
    importCreate.mockResolvedValue({ id: "wren", name: "Wren" });
    await press("Create");
    expect((importCreate.mock.calls[0]![0] as { importKey: string }).importKey).toBe(key);
  });

  it("forgets the Bots on Back", async () => {
    await paste();
    await press("Back");
    await press("Grok Bot");
    expect(boxes()).toHaveLength(0);
  });
});

describe("choosing Grok Bot files", () => {
  it("disables Continue while the chosen files are read", async () => {
    await open("Grok Bot");
    const grok = container!.querySelector('[data-testid="agent-import-grok"]')!;
    const reply = grok.querySelector<HTMLTextAreaElement>("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
        reply,
        "an earlier reply",
      );
      reply.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const button = (label: string) =>
      [...grok.querySelectorAll("button")].find((item) => item.textContent === label)!;
    expect(button("Continue").disabled).toBe(false);

    let finish!: Deferred<string>;
    const file = new File(["{}"], "grok-bot-export-a.json", { type: "application/json" });
    Object.defineProperty(file, "text", {
      value: () => {
        finish = deferred();
        return finish.promise;
      },
    });
    const input = grok.querySelector<HTMLInputElement>('[data-testid="agent-import-grok-file"]')!;
    await act(async () => {
      Object.defineProperty(input, "files", { configurable: true, value: [file] });
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(button("Continue").disabled).toBe(true);
    expect(button("Choose file").disabled).toBe(true);
    await act(async () => finish.resolve("not an export"));
  });
});

describe("choosing a Rakazo bot's export", () => {
  const exported = JSON.stringify({
    version: 1,
    exportedAt: "2026-11-20T09:00:00.000Z",
    bot: { name: "Juniper", description: "", instructions: "Check the forecast first." },
    memory: [{ path: "beds.md", content: "Bed 3 gets afternoon shade.\n" }],
    routines: [],
    files: [{ path: "notes/plan.md", content: "Sow in March." }],
    history: [{ id: "message-1", role: "user", blocks: [] }],
  });
  const exportFile = (name: string) => {
    const file = new File([exported], name, { type: "application/json", lastModified: 1 });
    Object.defineProperty(file, "text", { value: () => Promise.resolve(exported) });
    return file;
  };
  const choose = (...files: File[]) =>
    act(async () => {
      const input = field<HTMLInputElement>('[data-testid="agent-import-rakazo-file"]');
      Object.defineProperty(input, "files", { configurable: true, value: files });
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });

  it("sends neither its files nor its history, and keeps its import key when chosen again", async () => {
    importPreview.mockResolvedValue({ ...plan, source: "rakazo" });
    importCreate.mockRejectedValue(new Error("server down"));
    await open("Rakazo");
    await choose(exportFile("juniper-export.json"));
    await press("Create");
    await press("Back");
    await choose(exportFile("juniper-export.json"));
    await press("Create");

    const sent = JSON.parse(
      (importPreview.mock.calls[0]![0] as { files: { content: string }[] }).files[0]!.content,
    );
    expect(sent).not.toHaveProperty("files");
    expect(sent).not.toHaveProperty("history");
    expect(sent.leftOut).toEqual(["files", "history"]);
    const keys = importCreate.mock.calls.map(
      ([input]) => (input as { importKey: string }).importKey,
    );
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
  });

  it("lists two files with the same export as two bots, each with its own key", async () => {
    await open("Rakazo");
    await choose(exportFile("juniper-export.json"), exportFile("juniper-export.json"));
    expect(
      container!.querySelectorAll('[data-testid="agent-import-grok-bots"] [role="checkbox"]'),
    ).toHaveLength(2);
    importMany.mockResolvedValue([{ bot: { id: "a" } }, { bot: { id: "b" } }]);
    await press("Import 2 bots");
    const agents = (importMany.mock.calls[0]![0] as { agents: { importKey: string }[] }).agents;
    expect(new Set(agents.map((agent) => agent.importKey)).size).toBe(2);
  });

  it("lists a file that holds no export with why, and imports the others", async () => {
    const made: string[] = [];
    await open("Rakazo", <AgentImportForm onClose={noop} onCreated={(bot) => made.push(bot.id)} />);
    const notes = new File(["{}"], "notes.json", { type: "application/json", lastModified: 1 });
    Object.defineProperty(notes, "text", { value: () => Promise.resolve('{"title":"Notes"}') });
    await choose(exportFile("juniper-export.json"), notes);
    expect(container!.textContent).toContain("notes.json");
    expect(container!.textContent).toContain("That isn't a bot export from Rakazo.");
    importMany.mockResolvedValue([{ bot: { id: "a", name: "Juniper" } }]);
    await press("Import 1 bot");
    expect((importMany.mock.calls[0]![0] as { agents: unknown[] }).agents).toHaveLength(1);
    expect(made).toEqual([]);
    await press("Done");
    expect(made).toEqual(["a"]);
  });

  it("sends nothing while the ticked exports are more than one import takes", async () => {
    await open("Rakazo");
    const big = JSON.stringify({
      ...JSON.parse(exported),
      memory: [{ path: "journal.md", content: "x".repeat(900_000) }],
    });
    const files = Array.from({ length: 5 }, (_, index) => {
      const file = new File(["{}"], `bot-${index}.json`, { lastModified: 1 });
      Object.defineProperty(file, "text", { value: () => Promise.resolve(big) });
      return file;
    });
    await choose(...files);
    expect(container!.textContent).toContain(
      "Too many for one import. Untick some, then import the rest after.",
    );
    const button = [...container!.querySelectorAll("button")].find(
      (item) => item.textContent === "Import 5 bots",
    )!;
    expect(button.disabled).toBe(true);
    await act(async () => button.click());
    expect(importMany).not.toHaveBeenCalled();
  });

  const withJournal = (length: number) =>
    JSON.stringify({
      ...JSON.parse(exported),
      memory: [{ path: "journal.md", content: "x".repeat(length) }],
    });
  const fileOf = (name: string, text: string) => {
    const file = new File(["{}"], name, { type: "application/json", lastModified: 1 });
    Object.defineProperty(file, "text", { value: () => Promise.resolve(text) });
    return file;
  };
  const rakazoBoxes = () => [
    ...container!.querySelectorAll<HTMLElement>(
      '[data-testid="agent-import-grok-bots"] [role="checkbox"]:not([data-disabled])',
    ),
  ];

  const named = (name: string) =>
    JSON.stringify({ ...JSON.parse(exported), bot: { ...JSON.parse(exported).bot, name } });
  const sentKeys = (call: number) =>
    (importMany.mock.calls[call]![0] as { agents: { importKey: string }[] }).agents.map(
      (agent) => agent.importKey,
    );

  it("never takes another export with the same file name, size and date for an imported one", async () => {
    // A later export of the same bot differs only in what an import leaves on the device.
    const later = JSON.stringify({ ...JSON.parse(exported), history: [] });
    await open("Rakazo");
    await choose(fileOf("export.json", exported), fileOf("other.json", named("Finch")));
    importMany.mockResolvedValue([{ bot: { id: "a" } }, { bot: { id: "b" } }]);
    await press("Import 2 bots");
    await choose(fileOf("export.json", later), fileOf("other.json", named("Finch")));
    expect(rakazoBoxes()).toHaveLength(1);
    importMany.mockResolvedValue([{ bot: { id: "c" } }]);
    await press("Import 1 bot");
    expect(sentKeys(1)).toHaveLength(1);
    expect(sentKeys(0)).not.toContain(sentKeys(1)[0]);
  });

  it("drops a refusal once its bot is created from its review, then finishes", async () => {
    const made: string[] = [];
    importPreview.mockResolvedValue({ ...plan, source: "rakazo" });
    importCreate.mockResolvedValue({ id: "b" });
    await open("Rakazo", <AgentImportForm onClose={noop} onCreated={(bot) => made.push(bot.id)} />);
    await choose(
      fileOf("wren.json", named("Wren")),
      fileOf("heron.json", named("Heron")),
      fileOf("finch.json", named("Finch")),
    );
    await act(async () => rakazoBoxes()[2]!.click());
    importMany.mockResolvedValue([
      { bot: { id: "a" } },
      { error: "Server text", data: { reason: "instructions_too_long" } },
    ]);
    await press("Import 2 bots");
    expect(container!.textContent).toContain("Its instructions are longer than a bot can have.");
    await press("Review Heron");
    await press("Create");
    expect(container!.textContent).not.toContain(
      "Its instructions are longer than a bot can have.",
    );
    await act(async () => rakazoBoxes()[0]!.click());
    importMany.mockResolvedValue([{ bot: { id: "c" } }]);
    await press("Import 1 bot");
    expect(made).toEqual(["a"]);
  });

  it("lists an export too large to send as refused, and imports the others", async () => {
    await open("Rakazo");
    await choose(exportFile("juniper-export.json"), fileOf("big.json", withJournal(1_100_000)));
    expect(container!.textContent).toContain("big.json");
    expect(container!.textContent).toContain("This export is too large to import.");
    importMany.mockResolvedValue([{ bot: { id: "a", name: "Juniper" } }]);
    await press("Import 1 bot");
    expect((importMany.mock.calls[0]![0] as { agents: unknown[] }).agents).toHaveLength(1);
  });

  it("stays open after a part while any bot is left, until Done", async () => {
    const made: string[] = [];
    await open("Rakazo", <AgentImportForm onClose={noop} onCreated={(bot) => made.push(bot.id)} />);
    const big = withJournal(900_000);
    await choose(...Array.from({ length: 10 }, (_, index) => fileOf(`bot-${index}.json`, big)));
    for (const box of rakazoBoxes().slice(4)) await act(async () => box.click());
    importMany.mockResolvedValue(["a", "b", "c", "d"].map((id) => ({ bot: { id } })));
    await press("Import 4 bots");
    expect(made).toEqual([]);
    expect(rakazoBoxes()).toHaveLength(6);
    for (const box of rakazoBoxes().slice(0, 4)) await act(async () => box.click());
    importMany.mockResolvedValue(["e", "f", "g", "h"].map((id) => ({ bot: { id } })));
    await press("Import 4 bots");
    expect(made).toEqual([]);
    expect(rakazoBoxes()).toHaveLength(2);
    await press("Done");
    expect(made).toEqual(["a"]);
  });

  it("goes back to the list after creating a reviewed bot while others are left", async () => {
    const made: string[] = [];
    importPreview.mockResolvedValue({ ...plan, source: "rakazo" });
    importCreate.mockResolvedValue({ id: "a", name: "Juniper" });
    await open("Rakazo", <AgentImportForm onClose={noop} onCreated={(bot) => made.push(bot.id)} />);
    await choose(exportFile("juniper-export.json"), exportFile("juniper-export (1).json"));
    await press("Review Juniper");
    await press("Create");
    expect(made).toEqual([]);
    expect(container!.querySelector('[aria-label="Imported"]')).not.toBeNull();
    importMany.mockResolvedValue([{ bot: { id: "b" } }]);
    await press("Import 1 bot");
    const agents = (importMany.mock.calls[0]![0] as { agents: { importKey: string }[] }).agents;
    expect(agents.map((agent) => agent.importKey)).not.toContain(
      (importCreate.mock.calls[0]![0] as { importKey: string }).importKey,
    );
    expect(made).toEqual(["a"]);
  });

  it("shows a refused file after creating the only reviewable bot", async () => {
    const made: string[] = [];
    importPreview.mockResolvedValue({ ...plan, source: "rakazo" });
    importCreate.mockResolvedValue({ id: "a", name: "Juniper" });
    await open("Rakazo", <AgentImportForm onClose={noop} onCreated={(bot) => made.push(bot.id)} />);
    await choose(exportFile("juniper-export.json"), fileOf("notes.json", "{}"));
    await press("Review Juniper");
    await press("Create");
    expect(made).toEqual([]);
    expect(container!.textContent).toContain("That isn't a bot export from Rakazo.");
    await press("Done");
    expect(made).toEqual(["a"]);
  });

  it("names a single export too large to send, with why", async () => {
    await open("Rakazo");
    await choose(fileOf("big.json", withJournal(1_100_000)));
    expect(container!.textContent).toContain("big.json");
    expect(container!.textContent).toContain("This export is too large to import.");
    expect(importPreview).not.toHaveBeenCalled();
  });

  it("lists a single zip too large to read as refused, rather than failing the choice", async () => {
    await open("Rakazo");
    const zip = new File(["PK"], "bots.zip", { type: "application/zip", lastModified: 1 });
    Object.defineProperty(zip, "size", { value: 300 * 1024 * 1024 });
    await choose(zip);
    expect(container!.textContent).toContain("bots.zip");
    expect(container!.textContent).toContain("These files are too large to import.");
    expect(container!.querySelector('[data-testid="agent-import-error"]')).toBeNull();
    expect(importPreview).not.toHaveBeenCalled();
  });

  it("asks for fewer files than one import can take, before reading any", async () => {
    await open("Rakazo");
    const many = Array.from({ length: 101 }, (_, index) => exportFile(`bot-${index}.json`));
    await choose(...many);
    expect(container!.textContent).toContain("Choose at most 100 exports at a time.");
    expect(importPreview).not.toHaveBeenCalled();
  });
});

describe("Grok Bot mixed multi-bot import with groups and opt-in workspace files", () => {
  const mixedExport = JSON.stringify({
    format: "grok-bot-export",
    version: 1,
    bots: [
      {
        export_id: "ada-1",
        name: "Ada",
        instructions: "Lead ops.",
        workspace_files: [{ path: "docs/runbook.md", content: "# Runbook" }],
      },
      { export_id: "ben-2", name: "Ben", instructions: "Design." },
    ],
    groups: [{ export_id: "g-ops", name: "Ops Team", members: ["ada-1", "ben-2"] }],
  });

  const press = async (label: string) => {
    const button = [...container!.querySelectorAll("button")].find(
      (item) => item.textContent === label || item.getAttribute("aria-label") === label,
    )!;
    await act(async () => button.click());
  };

  it("reviews one bot with opt-in workspace files, returns to the list, batch-imports the rest, and restores the explicit group", async () => {
    importPreview.mockResolvedValue({
      source: "grok_bot",
      suggestedName: "Ada",
      suggestedDescription: "",
      instructions: [
        {
          id: "instructions:instructions",
          title: "Instructions",
          content: "Lead ops.\n",
          role: "working",
          stock: false,
          mentions: [],
        },
      ],
      memory: [],
      skills: [],
      model: null,
      mcpServers: [],
      routines: [],
      apiKeys: [],
      leftovers: [],
      workspaceFiles: [
        {
          id: "workspace:docs/runbook.md",
          path: "docs/runbook.md",
          title: "docs/runbook.md",
          content: "# Runbook",
          size: 9,
        },
      ],
      skipped: [],
    } satisfies AgentImportPlan);

    await open("Grok Bot");
    const grok = container!.querySelector('[data-testid="agent-import-grok"]')!;
    const textarea = grok.querySelector<HTMLTextAreaElement>("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
        textarea,
        mixedExport,
      );
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await press("Continue");

    // Groups section shows explicit group Ops Team with members Ada, Ben.
    const groupsSection = container!.querySelector('[data-testid="agent-import-grok-groups"]')!;
    expect(groupsSection).not.toBeNull();
    expect(groupsSection.textContent).toContain("Ops Team");
    expect(groupsSection.textContent).toContain("Ada, Ben");

    // Review Ada individually: Workspace files section starts unchecked (0 of 1).
    await press("Review Ada");
    const wsSection = container!.querySelector('[data-testid="agent-import-workspace-files"]')!;
    expect(wsSection).not.toBeNull();
    expect(wsSection.textContent).toContain("0 of 1");
    const wsBox = wsSection.querySelector<HTMLElement>('[role="checkbox"]')!;
    expect(wsBox.getAttribute("aria-checked")).toBe("false");

    // Opt in to the workspace file and create Ada -> returns to the list with Ada marked Imported.
    await act(async () => wsBox.click());
    importCreate.mockResolvedValue({ id: "bot-ada", name: "Ada" });
    await press("Create");
    expect(importCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        selection: expect.objectContaining({
          workspaceFiles: ["workspace:docs/runbook.md"],
        }),
      }),
    );

    // Back in the list: Ben and Ops Team remain. Import Ben + restore Ops Team.
    importMany.mockResolvedValue([{ bot: { id: "bot-ben", name: "Ben" } }]);
    importGroups.mockResolvedValue([{ group: { id: "group-ops", name: "Ops Team", members: [] } }]);
    await press("Import 1 Bot");

    expect(importMany).toHaveBeenCalledTimes(1);
    expect(importGroups).toHaveBeenCalledWith({
      groups: [{ name: "Ops Team", botIds: ["bot-ada", "bot-ben"] }],
    });
  });

  it("clears a failed group request on retry while retaining the missing-member warning", async () => {
    await open("Grok Bot");
    const textarea = container!.querySelector<HTMLTextAreaElement>(
      '[data-testid="agent-import-grok"] textarea',
    )!;
    await act(async () => {
      const archive = JSON.parse(mixedExport);
      archive.groups[0].members.push("missing");
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
        textarea,
        JSON.stringify(archive),
      );
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await press("Continue");
    importMany.mockResolvedValue([
      { bot: { id: "a", name: "Ada" } },
      { bot: { id: "b", name: "Ben" } },
    ]);
    importGroups.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce([
      {
        group: {
          id: "ops",
          name: "Ops Team",
          members: [
            { botId: "a", name: "Ada" },
            { botId: "b", name: "Ben" },
          ],
        },
      },
    ]);
    await press("Import 2 Bots");
    const alert = () => container!.querySelector('[data-testid="agent-import-error"]');
    expect(alert()).not.toBeNull();
    await press("Restore 1 group");
    expect(alert()).toBeNull();
    expect(container!.textContent).toContain("Without missing");
    expect(importMany).toHaveBeenCalledTimes(1);
  });

  it("disables a group with clear copy when unticking a bot leaves fewer than 2 members", async () => {
    await open("Grok Bot");
    const grok = container!.querySelector('[data-testid="agent-import-grok"]')!;
    const textarea = grok.querySelector<HTMLTextAreaElement>("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
        textarea,
        mixedExport,
      );
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await press("Continue");

    // Untick the first bot (Ada): Ops Team now has only 1 member selected.
    const botBoxes = container!.querySelectorAll<HTMLElement>(
      '[data-testid="agent-import-grok-bots"] > ul [role="checkbox"]',
    );
    await act(async () => botBoxes[0]!.click());

    const groupsSection = container!.querySelector('[data-testid="agent-import-grok-groups"]')!;
    expect(groupsSection.textContent).toContain("Needs at least 2 imported bots.");
    const groupBox = groupsSection.querySelector<HTMLElement>('[role="checkbox"]')!;
    expect(groupBox.getAttribute("aria-disabled")).toBe("true");
  });
});
