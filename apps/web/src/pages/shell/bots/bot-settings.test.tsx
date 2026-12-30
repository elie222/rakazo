// @vitest-environment ctrl-dom

import type { Bot, McpServer } from "@rakazo/contracts";
import type { Deferred } from "@rakazo/core/test-async";
import { deferred, flush } from "@rakazo/core/test-async";
import type * as UiWeb from "@rakazo/ui-web";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { subscribeComposerOffer } from "../../../lib/composer/composer-draft";

const directConnection = {
  id: "muse",
  name: "My Muse",
  transport: "streamable_http",
  endpoint: "http://127.0.0.1:2351/rakazo/assistant/direct",
  enabled: true,
  organization: false,
  allBots: false,
  availability: { allSpaces: false, spaceIds: ["space-1"] },
  revision: 3,
} as McpServer;

const updateSpeech = vi.fn(async (_input: unknown) => ({}));
vi.mock("../../../lib/query/rpc", () => {
  const rpc = {
    // No earlier versions of the computer's files to restore.
    computer: {
      status: vi.fn(async () => ({ state: "stopped" })),
      homeVersions: vi.fn(async () => []),
    },
    botAvatars: { generation: vi.fn(async () => ({ available: false })) },
    agentSkills: {
      list: vi.fn(async () => [
        {
          id: "builtin:Rakazo",
          name: "Rakazo",
          description: "Docs",
          source: "builtin",
          readOnly: true,
        },
        {
          id: "skill-1",
          name: "Weekly digest",
          description: "Digest",
          source: "user",
          readOnly: false,
        },
      ]),
    },
    voice: { voices: vi.fn(async () => []) },
    models: {
      credentials: vi.fn(async () => []),
      list: vi.fn(async () => []),
    },
    me: vi.fn(async () => ({ userId: "owner", localAssistantChat: true })),
    mcp: {
      servers: { list: vi.fn(async () => [directConnection]) },
      assignments: {
        all: vi.fn(async () => [
          { botId: bot.id, serverId: directConnection.id, allowAllTools: true, allowedTools: [] },
        ]),
      },
    },
    spacePolicy: {
      get: vi.fn(async () => ({
        model: null,
        membersCreateBots: true,
        allowedTools: null,
        canEdit: true,
      })),
    },
    // This server receives no email, so the panel offers no address.
    bots: {
      browserEgress: vi.fn(async () => ({ available: false, setting: null })),
      emailAddress: vi.fn(async () => null),
      get: vi.fn(async () => bot),
      update: (input: unknown) => updateSpeech(input),
    },
  };
  return {
    rpc,
    rpcForSpace: () => rpc,
    createSpaceRpc: () => rpc,
    selectedSpaceId: () => null,
  };
});
vi.mock("@rakazo/ui-web", async (importOriginal) => ({
  OptionSelect: (await importOriginal<typeof UiWeb>()).OptionSelect,
  SectionHeading: ({ variant, ...props }: ComponentProps<"h3"> & { variant?: string }) => (
    <h3 data-variant={variant} {...props} />
  ),
  Button: ({
    variant: _variant,
    size: _size,
    ...props
  }: ComponentProps<"button"> & { variant?: string; size?: string }) => <button {...props} />,
  Input: (props: ComponentProps<"input">) => <input {...props} />,
  Textarea: (props: ComponentProps<"textarea">) => <textarea {...props} />,
  Switch: ({
    checked,
    onCheckedChange,
    ...props
  }: ComponentProps<"button"> & {
    checked?: boolean;
    onCheckedChange?: (checked: boolean) => void;
  }) => (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={() => onCheckedChange?.(!checked)}
      {...props}
    />
  ),
  DropdownMenu: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuTrigger: ({ children }: { children: ReactNode }) => (
    <button type="button">{children}</button>
  ),
  DropdownMenuContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuItem: ({
    variant: _variant,
    ...props
  }: ComponentProps<"button"> & { variant?: string }) => <button type="button" {...props} />,
  DropdownMenuCheckboxItem: ({
    checked,
    onCheckedChange,
    ...props
  }: ComponentProps<"button"> & {
    checked?: boolean;
    onCheckedChange?: (checked: boolean) => void;
  }) => (
    <button
      type="button"
      role="menuitemcheckbox"
      aria-checked={checked}
      onClick={() => onCheckedChange?.(!checked)}
      {...props}
    />
  ),
  DropdownMenuSeparator: () => <hr />,
  Popover: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  PopoverTrigger: (props: ComponentProps<"button">) => <button type="button" {...props} />,
  PopoverContent: () => null,
  Field: ({ children, ...props }: ComponentProps<"div"> & { orientation?: string }) => (
    <div {...props}>{children}</div>
  ),
  FieldLabel: ({ children, htmlFor, ...props }: ComponentProps<"label">) => (
    <label htmlFor={htmlFor} {...props}>
      {children}
    </label>
  ),
  ListSearchInput: () => null,
}));
vi.mock("./memory-suggestions-section", () => ({ MemorySuggestionsSection: () => null }));
vi.mock("../../space/ScratchpadSection", () => ({ ScratchpadSection: () => null }));
vi.mock("../../space/KnowledgeSection", () => ({ KnowledgeSection: () => null }));
vi.mock("./avatar-studio-popover", () => ({
  AvatarStudioPopover: ({ onGenerate }: { onGenerate?: () => void }) =>
    onGenerate ? (
      <button type="button" onClick={onGenerate}>
        Generate
      </button>
    ) : null,
}));
vi.mock("../../../components/pages/PagesList", () => ({ PagesList: () => null }));

import { BotSettings } from "./bot-panel";

const bot = {
  id: "bot-1",
  spaceId: "space-1",
  name: "Ada",
  conversationMode: "shared",
  title: "Helper",
  description: "Helps",
  instructions: "Helps",
  color: "ink",
  notifyOnFinish: true,
  pinned: false,
  sectionId: null,
  archivedAt: null,
  unread: false,
  parentBotId: null,
  memoryScope: null,
  threadId: "thread-1",
  preview: "",
  status: "idle",
  computerMode: "dedicated",
  fleetManagement: true,
  updatedAt: "2026-09-01T00:00:00.000Z",
  createdAt: "2026-09-01T00:00:00.000Z",
  voiceId: null,
  autoSpeak: false,
  modelProvider: null,
  modelId: null,
  thinkingLevel: null,
  teamChatAmbientEnabled: false,
  teamChatRules: "",
  disabledBuiltinTools: ["remember"],
  webhookConfigured: false,
  spawnKey: null,
} as Bot;

let container: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  queryClient.clear();
  container.remove();
});

type SavePatch = {
  disabledBuiltinTools?: string[];
  allSkills?: boolean;
  allowedSkillIds?: string[];
  name?: string;
  title?: string;
  fleetManagement?: boolean;
};

function setField(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

async function toolOptions(picker: HTMLElement) {
  await act(async () => picker.click());
  return [...document.querySelectorAll<HTMLElement>('[role="option"]')];
}

async function submitToolName(picker: HTMLElement, label: string) {
  const option = (await toolOptions(picker)).find((entry) => entry.textContent === label);
  await act(async () => option?.click());
  await act(flush);
}

async function renderSettings(onSave: (patch: SavePatch) => Promise<void>, currentBot = bot) {
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <BotSettings
          focusModel={1}
          bot={currentBot}
          onSave={onSave}
          onExport={async () => undefined}
          onClear={() => undefined}
        />
      </QueryClientProvider>,
    );
  });
  await act(flush);
}

it("offers the assigned Muse connection in a private bot's settings without a model", async () => {
  await renderSettings(async () => undefined, {
    ...bot,
    ownerId: "owner",
    conversationMode: "private",
  });
  const label = [...container.querySelectorAll("label")].find(
    (element) => element.textContent === "Assistant chat",
  );
  expect(label).toBeDefined();
  const picker = document.getElementById(label!.htmlFor);
  expect(picker).toBeTruthy();
  const choices = await toolOptions(picker!);
  expect(choices.some((option) => option.textContent === "My Muse")).toBe(true);
});

it("changes meeting speech independently without overwriting the other audience", async () => {
  const { rpc } = await import("../../../lib/query/rpc");
  vi.mocked(rpc.bots.get).mockResolvedValueOnce({
    ...bot,
    meetingVoiceAvailable: true,
    speakInInternalMeetings: true,
    speakInExternalMeetings: false,
  });
  await renderSettings(async () => undefined);
  const external = container.querySelector<HTMLButtonElement>('[id$="-external-speech"]');
  expect(container.querySelector('[id$="-internal-speech"]')?.getAttribute("aria-checked")).toBe(
    "true",
  );
  expect(external?.getAttribute("aria-checked")).toBe("false");
  await act(async () => external?.click());
  expect(updateSpeech).toHaveBeenCalledWith({ botId: bot.id, speakInExternalMeetings: true });
});

it("keeps a saved speech choice when the refresh fails so it can be reversed", async () => {
  const { rpc } = await import("../../../lib/query/rpc");
  const details = {
    ...bot,
    meetingVoiceAvailable: true,
    speakInInternalMeetings: true,
    speakInExternalMeetings: false,
  };
  vi.mocked(rpc.bots.get)
    .mockResolvedValueOnce(details)
    .mockRejectedValueOnce(new Error("Read failed"))
    .mockResolvedValueOnce(details);
  await renderSettings(async () => undefined);
  const external = container.querySelector<HTMLLabelElement>('label[for$="-external-speech"]');
  await act(async () => external?.click());
  await act(flush);
  expect(updateSpeech).toHaveBeenLastCalledWith({ botId: bot.id, speakInExternalMeetings: true });
  await act(async () => external?.click());
  expect(updateSpeech).toHaveBeenLastCalledWith({ botId: bot.id, speakInExternalMeetings: false });
});

describe("BotSettings rarely changed settings", () => {
  const rows = ["-auto-speak", "-daily-check-ins", "-cross-space"];

  it("hides retired rows at defaults and lets the user turn off bot management", async () => {
    const onSave = vi.fn<(patch: SavePatch) => Promise<void>>(async () => undefined);
    await renderSettings(onSave, { ...bot, disabledBuiltinTools: [] });
    for (const row of rows) expect(container.querySelector(`[id$="${row}"]`)).toBeNull();
    expect(container.querySelector('[data-testid="bot-settings-tools"]')).toBeNull();
    const toggle = container.querySelector<HTMLButtonElement>('button[id$="-fleet-management"]')!;
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    await act(async () => toggle.click());
    expect(onSave).toHaveBeenCalledExactlyOnceWith({ fleetManagement: false });
  });

  it("shows each one the bot has changed, and keeps it after it is put back", async () => {
    const onSave = vi.fn<(patch: SavePatch) => Promise<void>>(async () => undefined);
    await renderSettings(onSave, {
      ...bot,
      autoSpeak: true,
      dailyCheckIns: false,
      crossSpaceCommunication: false,
      fleetManagement: false,
    });
    const speechToggle = container.querySelector<HTMLButtonElement>('[id$="-auto-speak"]');
    const speechRow = container.querySelector<HTMLLabelElement>(
      `label[for="${speechToggle?.id ?? ""}"]`,
    );
    expect(speechRow?.htmlFor).toBe(speechToggle?.id);
    expect(speechRow?.textContent).toBe("Read replies aloud");
    expect(container.querySelector('label[for$="-daily-check-ins"]')?.textContent?.trim()).toBe(
      "Daily check-ins on unfinished work",
    );
    for (const [row, patch] of [
      ["-fleet-management", { fleetManagement: true }],
      ["-cross-space", { crossSpaceCommunication: true }],
      ["-daily-check-ins", { dailyCheckIns: true }],
    ] as const) {
      const toggle = container.querySelector<HTMLButtonElement>(`[id$="${row}"]`)!;
      expect(toggle.getAttribute("aria-checked")).toBe("false");
      await act(async () => toggle.click());
      await flush();
      expect(onSave).toHaveBeenLastCalledWith(patch);
      expect(container.querySelector(`[id$="${row}"]`)?.getAttribute("aria-checked")).toBe("true");
    }
  });

  it("offers short texts without enabling a lab", async () => {
    const onSave = vi.fn<(patch: SavePatch) => Promise<void>>(async () => undefined);
    await renderSettings(onSave);
    const toggle = container.querySelector<HTMLButtonElement>('[id$="-brief-updates"]')!;
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    await act(async () => toggle.click());
    await flush();
    expect(onSave).toHaveBeenLastCalledWith({ replyMode: "messages" });
  });
});

describe("BotSettings disabled tools", () => {
  it("omits the disabled-tool list from an unrelated save", async () => {
    const onSave = vi.fn<(patch: SavePatch) => Promise<void>>(async () => undefined);
    await renderSettings(onSave);

    const save = [...container.querySelectorAll("button")].find(
      (button) => button.getAttribute("role") === "switch" && button.id.endsWith("-notify-finish"),
    );
    if (!save) throw new Error("Missing save button");
    await act(async () => {
      save.click();
    });
    await act(flush);

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave.mock.calls[0]?.[0]).not.toHaveProperty("disabledBuiltinTools");
  });

  it("sends the disabled-tool list when that list changes", async () => {
    const onSave = vi.fn<(patch: SavePatch) => Promise<void>>(async () => undefined);
    await renderSettings(onSave);

    const toggle = container.querySelector<HTMLButtonElement>('[aria-label="Enable Remember"]');
    if (!toggle) throw new Error("Missing tool toggle");
    await act(async () => {
      toggle.click();
    });
    await act(flush);

    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ disabledBuiltinTools: [] }));
  });

  it("uses a refreshed server list for the next addition and removal", async () => {
    const onSave = vi.fn<(patch: SavePatch) => Promise<void>>(async () => undefined);
    await renderSettings(onSave);
    await renderSettings(onSave, { ...bot, disabledBuiltinTools: ["web_fetch"] });
    expect(container.querySelector('[id$="-disabled-remember"]')).toBeNull();
    const input = container.querySelector<HTMLElement>('[id$="-disabled-tools"]')!;
    await submitToolName(input, "Web search");
    expect(onSave.mock.calls[0]?.[0].disabledBuiltinTools).toEqual(["web_fetch", "web_search"]);
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[id$="-disabled-web_fetch"]')!.click();
    });
    expect(onSave.mock.calls[1]?.[0].disabledBuiltinTools).toEqual(["web_search"]);
  });

  it.each([false, true])(
    "rebases a refresh during an in-flight save (reject: %s)",
    async (reject) => {
      let release: Deferred | undefined;
      const onSave = vi
        .fn<(patch: SavePatch) => Promise<void>>()
        .mockImplementationOnce(async () => {
          release = deferred();
          await release.promise;
          if (reject) throw new Error("Network failed");
        })
        .mockResolvedValue(undefined);
      await renderSettings(onSave);
      const input = container.querySelector<HTMLElement>('[id$="-disabled-tools"]')!;
      await submitToolName(input, "Web search");
      await renderSettings(onSave, { ...bot, disabledBuiltinTools: ["web_fetch"] });
      await act(async () => {
        release?.resolve();
      });
      await act(flush);
      expect(container.querySelector('[id$="-disabled-remember"]')).toBeNull();
      expect(container.querySelector('[id$="-disabled-web_fetch"]')).not.toBeNull();
      if (reject) {
        expect(container.querySelector('[id$="-disabled-web_search"]')).toBeNull();
        await submitToolName(input, "Web search");
      }
      expect(onSave.mock.calls[1]?.[0].disabledBuiltinTools).toEqual(["web_fetch", "web_search"]);
      expect(container.querySelector('[id$="-disabled-web_search"]')).not.toBeNull();
    },
  );

  it("rebases queued edits and a removal on a refresh during a save", async () => {
    let release: Deferred | undefined;
    const onSave = vi
      .fn<(patch: SavePatch) => Promise<void>>()
      .mockImplementationOnce(async () => {
        release = deferred();
        await release.promise;
      })
      .mockResolvedValue(undefined);
    await renderSettings(onSave);
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[id$="-disabled-remember"]')!.click();
    });
    const input = container.querySelector<HTMLElement>('[id$="-disabled-tools"]')!;
    await submitToolName(input, "Web search");
    await renderSettings(onSave, { ...bot, disabledBuiltinTools: ["remember", "web_fetch"] });
    await act(async () => {
      release?.resolve();
    });
    await act(flush);
    expect(onSave.mock.calls.map(([patch]) => patch.disabledBuiltinTools)).toEqual([
      [],
      ["web_fetch"],
      ["web_fetch", "web_search"],
    ]);
    expect(container.querySelector('[id$="-disabled-remember"]')).toBeNull();
    expect(container.querySelector('[id$="-disabled-web_fetch"]')).not.toBeNull();
    expect(container.querySelector('[id$="-disabled-web_search"]')).not.toBeNull();
  });

  it("reconciles a fresh server list even when it matches the opening value", async () => {
    const onSave = vi.fn<(patch: SavePatch) => Promise<void>>(async () => undefined);
    await renderSettings(onSave);
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[id$="-disabled-remember"]')!.click();
    });
    expect(container.querySelector('[id$="-disabled-remember"]')).toBeNull();
    await renderSettings(onSave, { ...bot, disabledBuiltinTools: ["remember"] });
    expect(container.querySelector('[id$="-disabled-remember"]')).not.toBeNull();
    const input = container.querySelector<HTMLElement>('[id$="-disabled-tools"]')!;
    await submitToolName(input, "Web search");
    expect(onSave.mock.calls[1]?.[0].disabledBuiltinTools).toEqual(["remember", "web_search"]);
  });

  it("drops a failed disable so the same name can be saved again", async () => {
    let fail = true;
    const onSave = vi.fn<(patch: SavePatch) => Promise<void>>(async () => {
      if (fail) throw new Error("Network failed");
    });
    await renderSettings(onSave);

    const input = container.querySelector<HTMLElement>('[id$="-disabled-tools"]');
    if (!input) throw new Error("Missing tool field");
    await submitToolName(input, "Web search");

    expect(container.textContent).toContain("Network failed");
    expect(container.textContent).toContain("Remember");
    expect(container.querySelector('[id$="-disabled-web_search"]')).toBeNull();

    fail = false;
    await submitToolName(input, "Web search");

    expect(onSave).toHaveBeenCalledTimes(2);
    expect(onSave.mock.calls[1]?.[0]).toEqual(
      expect.objectContaining({ disabledBuiltinTools: ["remember", "web_search"] }),
    );
    expect(container.querySelector('[id$="-disabled-web_search"]')).not.toBeNull();
    expect(container.textContent).not.toContain("Network failed");
  });

  it("restores a tool when turning it back on fails", async () => {
    const onSave = vi.fn<(patch: SavePatch) => Promise<void>>(async () => {
      throw new Error("Network failed");
    });
    await renderSettings(onSave);

    const toggle = container.querySelector<HTMLButtonElement>('[id$="-disabled-remember"]');
    if (!toggle) throw new Error("Missing tool toggle");
    await act(async () => {
      toggle.click();
    });
    await act(flush);

    expect(container.textContent).toContain("Network failed");
    expect(container.querySelector('[id$="-disabled-remember"]')).not.toBeNull();
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ disabledBuiltinTools: [] }));
  });

  it("keeps a newer disable when an earlier save fails", async () => {
    let releaseFirst: Deferred | undefined;
    const onSave = vi.fn<(patch: SavePatch) => Promise<void>>(async (patch) => {
      const tools = patch.disabledBuiltinTools ?? [];
      if (tools.includes("web_search") && !tools.includes("web_fetch")) {
        releaseFirst = deferred();
        await releaseFirst.promise;
        throw new Error("Network failed");
      }
    });
    await renderSettings(onSave);

    const input = container.querySelector<HTMLElement>('[id$="-disabled-tools"]');
    if (!input) throw new Error("Missing tool field");
    await submitToolName(input, "Web search");
    expect(releaseFirst).toBeDefined();
    await submitToolName(input, "Web fetch");

    expect(container.querySelector('[id$="-disabled-web_search"]')).not.toBeNull();
    expect(container.querySelector('[id$="-disabled-web_fetch"]')).not.toBeNull();

    await act(async () => {
      releaseFirst?.resolve();
    });
    await act(flush);
    await act(flush);

    expect(onSave).toHaveBeenCalledTimes(2);
    expect(onSave.mock.calls[1]?.[0]).toEqual(
      expect.objectContaining({
        disabledBuiltinTools: ["remember", "web_search", "web_fetch"],
      }),
    );
    expect(container.querySelector('[id$="-disabled-web_search"]')).not.toBeNull();
    expect(container.querySelector('[id$="-disabled-web_fetch"]')).not.toBeNull();
    expect(container.textContent).not.toContain("Network failed");
  });

  it("returns to the last saved list when a later disable also fails", async () => {
    let releaseFirst: Deferred | undefined;
    const onSave = vi.fn<(patch: SavePatch) => Promise<void>>(async (patch) => {
      const tools = patch.disabledBuiltinTools ?? [];
      if (tools.includes("web_search") && !tools.includes("web_fetch")) {
        releaseFirst = deferred();
        await releaseFirst.promise;
      }
      throw new Error("Network failed");
    });
    await renderSettings(onSave);

    const input = container.querySelector<HTMLElement>('[id$="-disabled-tools"]');
    if (!input) throw new Error("Missing tool field");
    await submitToolName(input, "Web search");
    await submitToolName(input, "Web fetch");
    await act(async () => {
      releaseFirst?.resolve();
    });
    await act(flush);
    await act(flush);

    expect(container.textContent).toContain("Network failed");
    expect(container.querySelector('[id$="-disabled-remember"]')).not.toBeNull();
    expect(container.querySelector('[id$="-disabled-web_search"]')).toBeNull();
    expect(container.querySelector('[id$="-disabled-web_fetch"]')).toBeNull();
  });

  it("offers only known tools and excludes tools already disabled", async () => {
    await renderSettings(vi.fn(async () => undefined));
    const picker = container.querySelector<HTMLElement>('[id$="-disabled-tools"]')!;
    const labels = async () => (await toolOptions(picker)).map((option) => option.textContent);
    const offered = await labels();
    expect(offered).toContain("Web search");
    expect(offered).not.toContain("Remember");
    await act(async () => picker.click());
    await submitToolName(picker, "Web search");
    const remaining = await labels();
    expect(remaining).toContain("Web fetch");
    expect(remaining).not.toContain("Web search");
  });
});

it("omits projected identity values on unrelated saves but commits explicit inline edits", async () => {
  const onSave = vi.fn<(patch: SavePatch) => Promise<void>>(async () => undefined);
  await renderSettings(onSave, { ...bot, name: "Бот" });
  await act(async () =>
    container.querySelector<HTMLButtonElement>('[id$="-notify-finish"]')!.click(),
  );
  expect(onSave.mock.calls[0]?.[0]).not.toHaveProperty("name");
  await act(async () =>
    container.querySelector<HTMLButtonElement>('[aria-label="Edit name"]')!.click(),
  );
  const input = container.querySelector<HTMLInputElement>('[aria-label="Name"]')!;
  await act(async () => setField(input, "SupportBot2026"));
  await act(async () =>
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
  );
  expect(onSave.mock.calls[1]?.[0]).toMatchObject({ name: "SupportBot2026" });
});

it("puts the picture request in the chat's composer and closes the panel", async () => {
  const { rpc } = (await import("../../../lib/query/rpc")) as unknown as {
    rpc: { botAvatars: Record<string, ReturnType<typeof vi.fn>> };
  };
  rpc.botAvatars.generation!.mockResolvedValueOnce({ available: true });
  const offered = vi.fn();
  const unsubscribe = subscribeComposerOffer(`bot:${bot.id}`, offered);
  const onClose = vi.fn();
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <BotSettings
          focusModel={1}
          bot={bot}
          onSave={vi.fn(async () => undefined)}
          onExport={async () => undefined}
          onClear={() => undefined}
          onClose={onClose}
        />
      </QueryClientProvider>,
    );
  });
  await act(flush);
  const generate = [...document.querySelectorAll("button")].find(
    (button) => button.textContent?.trim() === "Generate",
  );
  await act(async () => generate!.click());
  await act(flush);
  unsubscribe();
  expect(offered).toHaveBeenCalledWith(expect.stringContaining("profile picture"));
  expect(onClose).toHaveBeenCalled();
});

it("offers Share as template only to the member who made the bot", async () => {
  const { rpc } = (await import("../../../lib/query/rpc")) as unknown as {
    rpc: { me: ReturnType<typeof vi.fn> };
  };
  rpc.me.mockResolvedValue({ userId: "user-1", templateSharingEnabled: true });
  const offered = () =>
    [...document.querySelectorAll("button, [role='menuitem']")].some(
      (item) => item.textContent?.trim() === "Share as template",
    );

  await renderSettings(
    vi.fn(async () => undefined),
    { ...bot, ownerId: "user-2" },
  );
  expect(offered()).toBe(false);
  await act(async () => root.unmount());
  root = createRoot(container);
  await renderSettings(
    vi.fn(async () => undefined),
    { ...bot, ownerId: "user-1" },
  );
  expect(offered()).toBe(true);
  rpc.me.mockResolvedValue({});
});

it("scopes skills per bot from Settings and defaults to All", async () => {
  const onSave = vi.fn<(patch: SavePatch) => Promise<void>>(async () => undefined);
  await renderSettings(onSave, { ...bot, allSkills: true, allowedSkillIds: [] });

  const checkbox = (label: string) =>
    [...container.querySelectorAll<HTMLButtonElement>('[role="menuitemcheckbox"]')].find(
      (item) => item.textContent?.trim() === label,
    );

  // Turning off "All skills" switches to an explicit list (initially empty = None).
  await act(async () => checkbox("All skills")?.click());
  await act(flush);
  expect(onSave).toHaveBeenLastCalledWith({ allSkills: false, allowedSkillIds: [] });

  // Selecting a specific skill adds it to allowedSkillIds.
  await act(async () => checkbox("Weekly digest")?.click());
  await act(flush);
  expect(onSave).toHaveBeenLastCalledWith({ allSkills: false, allowedSkillIds: ["skill-1"] });

  // Turning "All skills" back on preserves allowedSkillIds while enabling all skills.
  await act(async () => checkbox("All skills")?.click());
  await act(flush);
  expect(onSave).toHaveBeenLastCalledWith({ allSkills: true, allowedSkillIds: ["skill-1"] });
});
