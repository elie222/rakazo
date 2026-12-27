// @vitest-environment jsdom

import type { Bot, Routine } from "@rakazo/contracts";
import type { Deferred } from "@rakazo/core/test-async";
import { deferred } from "@rakazo/core/test-async";
import { toast } from "@rakazo/ui-web";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { createSpaceRpc } from "../../lib/query/rpc";
import { useRoutineEditor } from "./use-routine-editor";

const routine: Routine = {
  id: "routine-1",
  botId: "bot-1",
  name: "Daily",
  prompt: "",
  crons: ["0 9 * * *"],
  timezone: "UTC",
  active: true,
  notify: true,
  inChat: false,
  webhookEnabled: false,
  githubEnabled: false,
  messageProvider: null,
  emailSenders: null,
  eventFilters: {},
  modelProvider: null,
  modelId: null,
  thinkingLevel: null,
  watch: null,
  watchState: null,
  lastRunAt: null,
  nextRunAt: null,
  endsAt: null,
  createdAt: "2026-10-01T00:00:00.000Z",
};

let root: Root;
let editor: ReturnType<typeof useRoutineEditor>;
let finishUpdate: Deferred<Routine>;
const update = vi.fn();
const create = vi.fn();
const ensureWebhookSecret = vi.fn();
const rotateWebhookSecret = vi.fn();
const testRun = vi.fn();
const openGroup = vi.fn();
const refreshThread = vi.fn(async () => ({}) as never);
let activeBot: Bot;
const activeBotId = { current: "" };

function Harness() {
  editor = useRoutineEditor({
    rpc: {
      routines: { update, create, testRun },
      bots: { ensureWebhookSecret, rotateWebhookSecret },
    } as unknown as ReturnType<typeof createSpaceRpc>,
    active: activeBot,
    activeBotId,
    timezone: "UTC",
    chatConnections: [],
    messagingProviders: [],
    setBots: () => {},
    refreshThread,
    openGroup,
    setPanel: () => {},
  });
  return null;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  activeBot = { id: "bot-1", webhookConfigured: false } as Bot;
  activeBotId.current = activeBot.id;
  update.mockImplementation(() => {
    finishUpdate = deferred();
    return finishUpdate.promise;
  });
  root = createRoot(document.createElement("div"));
  act(() => root.render(<Harness />));
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it("does not supersede the new chat's refresh when a switch update finishes", async () => {
  act(() => editor.editRoutine(routine));
  let saving!: Promise<void>;
  act(() => {
    saving = editor.editorProps!.onSetActive(false) as unknown as Promise<void>;
  });
  activeBotId.current = "bot-2";
  await act(async () => {
    finishUpdate.resolve({ ...routine, active: false });
    await saving;
  });
  expect(refreshThread).not.toHaveBeenCalled();
  expect(editor.editorProps!.saving).toBe(false);
});

it("skips the former chat's refresh when a routine run is accepted after switching", async () => {
  const accepted = deferred<{ groupId: null }>();
  testRun.mockReturnValueOnce(accepted.promise);
  let running!: Promise<void>;
  act(() => {
    running = editor.runFromList!(routine);
  });
  activeBotId.current = "bot-2";
  await act(async () => {
    accepted.resolve({ groupId: null });
    await running;
  });
  expect(refreshThread).not.toHaveBeenCalled();
  expect(editor.editorProps!.running).toBe(false);
});

it("keeps edits made while a save is in flight", async () => {
  act(() => editor.editRoutine(routine));
  act(() => editor.editorProps!.onChange({ ...editor.editorProps!.draft, name: "Weekly" }));

  let saving!: Promise<void>;
  act(() => {
    saving = editor.editorProps!.onSave() as unknown as Promise<void>;
  });
  expect(update).toHaveBeenCalledWith(expect.objectContaining({ name: "Weekly" }));
  act(() => editor.editorProps!.onChange({ ...editor.editorProps!.draft, name: "Monthly" }));

  await act(async () => {
    finishUpdate.resolve({ ...routine, name: "Weekly", prompt: "Check in." });
    await saving;
  });

  expect(editor.editingRoutine?.name).toBe("Weekly");
  expect(editor.editorProps!.draft.name).toBe("Monthly");
  expect(editor.editorProps!.draft.prompt).toBe("Check in.");
});

it("saves a routine that only a described Space event starts", async () => {
  act(() => editor.startRoutine());
  const spaceEvents = [{ topic: "server.note", description: " an outage " }];
  act(() => editor.editorProps!.onChange({ ...editor.editorProps!.draft, spaceEvents }));
  create.mockResolvedValueOnce(routine);
  await act(async () => editor.editorProps!.onSave());
  expect(create.mock.calls[0]?.[0].subscriptions).toEqual([
    { kind: "event", topic: "server.note", description: "an outage" },
  ]);
});

it("saves a copy in the zone of the routine it copies", async () => {
  const newYork = { ...routine, timezone: "America/New_York" };
  create.mockResolvedValue({ ...newYork, id: "routine-2", active: false });
  act(() => editor.editRoutine(newYork));
  act(() => editor.editorProps!.onCopy());
  expect(editor.editorProps!.timezone).toBe("America/New_York");
  await act(async () => {
    await editor.editorProps!.onSave();
  });
  expect(create).toHaveBeenCalledWith(
    expect.objectContaining({ timezone: "America/New_York", active: false }),
  );
});

it("sends on/off only when the save changes it", async () => {
  update.mockResolvedValue(routine);
  act(() => editor.editRoutine(routine));
  act(() => editor.editorProps!.onChange({ ...editor.editorProps!.draft, name: "Renamed" }));
  await act(async () => {
    await editor.editorProps!.onSave();
  });
  expect(update.mock.calls[0]![0]).not.toHaveProperty("active");

  act(() => editor.editorProps!.onChange({ ...editor.editorProps!.draft, active: false }));
  await act(async () => {
    await editor.editorProps!.onSave();
  });
  expect(update.mock.calls[1]![0]).toMatchObject({ active: false });
});

it("sends Use my computer only when the owner flips it", async () => {
  const own = { ...routine, prompt: "Check the backups", useComputer: false };
  update.mockResolvedValue(own);
  act(() => editor.editRoutine(own));
  act(() => editor.editorProps!.onChange({ ...editor.editorProps!.draft, name: "Renamed" }));
  await act(async () => {
    await editor.editorProps!.onSave();
  });
  expect(update.mock.calls[0]![0]).not.toHaveProperty("useComputer");

  act(() => editor.editorProps!.onChange({ ...editor.editorProps!.draft, useComputer: true }));
  await act(async () => {
    await editor.editorProps!.onSave();
  });
  expect(update.mock.calls[1]![0]).toMatchObject({ useComputer: true });
});

it("approves again the prompt shown when a save edits it while Use my computer is on", async () => {
  const own = { ...routine, prompt: "Check the backups", useComputer: true };
  update.mockResolvedValue(own);
  act(() => editor.editRoutine(own));
  act(() => editor.editorProps!.onChange({ ...editor.editorProps!.draft, active: !own.active }));
  await act(async () => {
    await editor.editorProps!.onSave();
  });
  expect(update.mock.calls[0]![0]).not.toHaveProperty("useComputer");

  act(() => editor.editRoutine(own));
  act(() => editor.editorProps!.onChange({ ...editor.editorProps!.draft, prompt: "Twice" }));
  await act(async () => {
    await editor.editorProps!.onSave();
  });
  expect(update.mock.calls[1]![0]).toMatchObject({ useComputer: true, prompt: "Twice" });
});

it("never sends Use my computer for a routine that doesn't offer it", async () => {
  update.mockResolvedValue(routine);
  act(() => editor.editRoutine(routine));
  act(() => editor.editorProps!.onChange({ ...editor.editorProps!.draft, useComputer: true }));
  await act(async () => {
    await editor.editorProps!.onSave();
  });
  expect(update.mock.calls[0]![0]).not.toHaveProperty("useComputer");
});

it("shows a revealed webhook secret only for the bot it belongs to", async () => {
  let finishEnsure!: Deferred<{ secret: string }>;
  ensureWebhookSecret.mockImplementation(() => {
    finishEnsure = deferred();
    return finishEnsure.promise;
  });
  let ensuring!: Promise<void>;
  act(() => {
    ensuring = editor.editorProps!.onEnsureWebhook() as Promise<void>;
  });

  activeBot = { id: "bot-2", webhookConfigured: false } as Bot;
  act(() => root.render(<Harness />));
  await act(async () => {
    finishEnsure.resolve({ secret: "secret-1" });
    await ensuring;
  });
  expect(editor.editorProps!.webhook.secret).toBeNull();
  expect(editor.editorProps!.webhook.configured).toBe(false);

  activeBot = { id: "bot-1", webhookConfigured: true } as Bot;
  act(() => root.render(<Harness />));
  expect(editor.editorProps!.webhook.secret).toBe("secret-1");
});

it("keeps each bot's revealed secret when key requests overlap", async () => {
  const finishFirst = deferred<{ secret: string }>();
  const finishSecond = deferred<{ secret: string }>();
  ensureWebhookSecret
    .mockReturnValueOnce(finishFirst.promise)
    .mockReturnValueOnce(finishSecond.promise);
  let first!: Promise<void>;
  act(() => {
    first = editor.editorProps!.onEnsureWebhook() as Promise<void>;
  });
  activeBot = { id: "bot-2", webhookConfigured: false } as Bot;
  act(() => root.render(<Harness />));
  let second!: Promise<void>;
  act(() => {
    second = editor.editorProps!.onEnsureWebhook() as Promise<void>;
  });
  await act(async () => {
    finishFirst.resolve({ secret: "secret-1" });
    finishSecond.resolve({ secret: "secret-2" });
    await Promise.all([first, second]);
  });
  expect(editor.editorProps!.webhook.secret).toBe("secret-2");

  activeBot = { id: "bot-1", webhookConfigured: true } as Bot;
  act(() => root.render(<Harness />));
  expect(editor.editorProps!.webhook.secret).toBe("secret-1");
});

it("shows no key when the bot already had one", async () => {
  ensureWebhookSecret.mockResolvedValue({ path: "/hooks/bot-1", webhookConfigured: true });
  await act(async () => {
    await editor.editorProps!.onEnsureWebhook();
  });
  expect(editor.editorProps!.webhook.secret).toBeNull();
  expect(editor.editorProps!.error).toBeNull();
});

it("replaces the key when asked to rotate it", async () => {
  rotateWebhookSecret.mockResolvedValue({ secret: "secret-new" });
  await act(async () => {
    await editor.editorProps!.onRotateWebhook();
  });
  expect(ensureWebhookSecret).not.toHaveBeenCalled();
  expect(editor.editorProps!.webhook.secret).toBe("secret-new");
});

it("never shows a made key once a later rotation has landed", async () => {
  const made = deferred<{ secret: string }>();
  ensureWebhookSecret.mockReturnValue(made.promise);
  rotateWebhookSecret.mockResolvedValue({ secret: "secret-rotated" });
  let ensuring!: Promise<void>;
  act(() => {
    ensuring = editor.editorProps!.onEnsureWebhook() as Promise<void>;
  });
  await act(async () => {
    await editor.editorProps!.onRotateWebhook();
  });
  await act(async () => {
    made.resolve({ secret: "secret-revoked" });
    await ensuring;
  });
  expect(editor.editorProps!.webhook.secret).toBe("secret-rotated");
});

it("shows why a key cannot be set instead of leaving the rejection unhandled", async () => {
  ensureWebhookSecret.mockRejectedValue(
    Object.assign(new Error("Forbidden"), { code: "FORBIDDEN", status: 403 }),
  );
  await act(async () => {
    await editor.editorProps!.onEnsureWebhook();
  });
  expect(editor.editorProps!.error).toBe("Only the bot's creator can set its webhook key.");
});

it("drops a key failure that arrives after switching to another bot", async () => {
  let fail!: Deferred<{ secret: string }>;
  ensureWebhookSecret.mockImplementation(() => {
    fail = deferred();
    return fail.promise;
  });
  let ensuring!: Promise<void>;
  act(() => {
    ensuring = editor.editorProps!.onEnsureWebhook() as Promise<void>;
  });
  activeBotId.current = "bot-2";
  await act(async () => {
    fail.reject(Object.assign(new Error("Forbidden"), { code: "FORBIDDEN" }));
    await ensuring;
  });
  expect(editor.editorProps!.error).toBeNull();
});

it("shares a pending Run now request between the list and the editor", async () => {
  const started = deferred<{ groupId: string }>();
  testRun.mockReturnValueOnce(started.promise);
  act(() => editor.editRoutine({ ...routine, id: "other" }));
  act(() => {
    void editor.runFromList!(routine);
    void editor.editorProps!.onTestRun();
  });
  expect(testRun).toHaveBeenCalledExactlyOnceWith({ routineId: routine.id });
  expect(editor.runFromList).toBeUndefined();
  await act(async () => started.resolve({ groupId: "group-1" }));
  expect(openGroup).toHaveBeenCalledWith("group-1");
  expect(editor.runFromList).toBeDefined();
});

it("reports a failed list run even after switching chats and allows a retry", async () => {
  const notify = vi.spyOn(toast, "error");
  try {
    testRun.mockRejectedValueOnce(new Error("Routine unavailable"));
    await act(async () => {
      const pending = editor.runFromList!(routine);
      activeBotId.current = "bot-2";
      await pending;
    });
    expect(notify).toHaveBeenCalledOnce();
    expect(editor.editingRoutine).toBeNull();
    expect(editor.runFromList).toBeDefined();
  } finally {
    notify.mockRestore();
  }
});

it("opens the group a group routine's Run now went to", async () => {
  testRun.mockResolvedValue({ runId: "run-1", groupId: "group-1" });
  act(() => editor.editRoutine(routine));
  await act(async () => {
    await editor.editorProps!.onTestRun();
  });
  expect(testRun).toHaveBeenCalledWith({ routineId: "routine-1" });
  expect(openGroup).toHaveBeenCalledWith("group-1");
  expect(refreshThread).not.toHaveBeenCalled();
});

it("stays put when they moved to another chat before the run was accepted", async () => {
  testRun.mockResolvedValue({ runId: "run-1", groupId: "group-1" });
  act(() => editor.editRoutine(routine));
  activeBotId.current = "bot-2";
  await act(async () => {
    await editor.editorProps!.onTestRun();
  });
  expect(openGroup).not.toHaveBeenCalled();
});

it("refreshes the bot's chat when Run now ran there", async () => {
  testRun.mockResolvedValue({ runId: "run-1", groupId: null });
  act(() => editor.editRoutine(routine));
  await act(async () => {
    await editor.editorProps!.onTestRun();
  });
  expect(refreshThread).toHaveBeenCalledWith("bot-1");
  expect(openGroup).not.toHaveBeenCalled();
});

it("keeps the trigger snapshot from Edit when toggling returns a newer routine", async () => {
  const opened = { ...routine, subscriptions: [] };
  act(() => editor.editRoutine(opened));
  update.mockResolvedValue({
    ...opened,
    active: false,
    subscriptions: [{ kind: "event", topic: "deploy" }],
  });
  await act(async () => {
    await editor.editorProps!.onSetActive(false);
  });
  act(() => editor.editorProps!.onChange({ ...editor.editorProps!.draft, emailSenders: "owner" }));
  await act(async () => {
    await editor.editorProps!.onSave();
  });
  expect(update.mock.calls[1]![0]).toMatchObject({
    expectedSubscriptions: [],
    subscriptions: [{ kind: "email", senders: "owner" }],
  });
});

it("sends a described routine's triggers only when they change", async () => {
  const described = {
    ...routine,
    subscriptions: [
      { kind: "event" as const, topic: "server.note", description: "an outage" },
      {
        kind: "app" as const,
        provider: "mail",
        app: "mail",
        event: "received",
        accountId: "account-1",
        description: "a complaint",
      },
    ],
  };
  update.mockResolvedValue(described);
  const save = async (change: object) => {
    act(() => editor.editRoutine(described));
    act(() => editor.editorProps!.onChange({ ...editor.editorProps!.draft, ...change }));
    await act(async () => editor.editorProps!.onSave());
    return update.mock.lastCall![0];
  };
  expect(await save({ name: "Renamed" })).not.toHaveProperty("subscriptions");
  expect(await save({ spaceEvents: [{ topic: "server.note", description: "" }] })).toMatchObject({
    expectedSubscriptions: described.subscriptions,
    subscriptions: [{ kind: "event", topic: "server.note" }, described.subscriptions[1]],
  });
});

it("sends the words that limit events only when they were edited", async () => {
  // Set in chat, where a phrase may hold the comma this field splits on.
  const chat = {
    ...routine,
    crons: [],
    messageProvider: "slack",
    eventFilters: { chat: { contains: ["Hello, world"] } },
  };
  update.mockResolvedValue(chat);
  act(() => editor.editRoutine(chat));
  act(() => editor.editorProps!.onChange({ ...editor.editorProps!.draft, name: "Renamed" }));
  await act(async () => {
    await editor.editorProps!.onSave();
  });
  expect(update.mock.calls[0]![0]).not.toHaveProperty("eventFilters");

  act(() =>
    editor.editorProps!.onChange({
      ...editor.editorProps!.draft,
      eventContains: { chat: "invoice, receipt" },
    }),
  );
  await act(async () => {
    await editor.editorProps!.onSave();
  });
  expect(update.mock.calls[1]![0]).toMatchObject({
    subscriptions: [{ kind: "chat", provider: "slack", contains: ["invoice", "receipt"] }],
  });
});

it("saves none of the typed words for a trigger the routine no longer has", async () => {
  create.mockResolvedValue({ ...routine, id: "routine-2", active: false });
  act(() => editor.editRoutine(routine));
  act(() => editor.editorProps!.onCopy());
  // Left behind by a trigger since removed; the field is hidden, so it can't be corrected.
  act(() =>
    editor.editorProps!.onChange({
      ...editor.editorProps!.draft,
      eventContains: { webhook: "x".repeat(201) },
    }),
  );
  await act(async () => {
    await editor.editorProps!.onSave();
  });
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ subscriptions: [] }));
});

it("keeps whole the words set in chat when another field is saved or the routine copied", async () => {
  const contains = ["Hello, world", ...Array.from({ length: 9 }, (_, index) => `word ${index}`)];
  const eventFilters = { chat: { contains } };
  const chat = { ...routine, crons: [], messageProvider: "slack", eventFilters };
  update.mockResolvedValue(chat);
  create.mockResolvedValue({ ...chat, id: "routine-2", active: false });
  act(() => editor.editRoutine(chat));
  act(() => editor.editorProps!.onChange({ ...editor.editorProps!.draft, name: "Renamed" }));
  await act(async () => {
    await editor.editorProps!.onSave();
  });
  expect(editor.editorProps!.error).toBeNull();
  expect(update).toHaveBeenCalledTimes(1);

  act(() => editor.editorProps!.onCopy());
  await act(async () => {
    await editor.editorProps!.onSave();
  });
  expect(create).toHaveBeenCalledWith(
    expect.objectContaining({ subscriptions: [{ kind: "chat", provider: "slack", contains }] }),
  );
});

it.each(["success", "failure"])("drops %s after a new link", async (outcome) => {
  act(() => editor.editRoutine(routine));
  let saving!: Promise<void>;
  act(() => {
    saving = editor.editorProps!.onSave() as unknown as Promise<void>;
  });
  const other = { ...routine, id: "routine-2", name: "Weekly" };
  act(() => editor.editRoutine(other));
  await act(async () => {
    if (outcome === "success") finishUpdate.resolve({ ...routine, prompt: "Check in." });
    else finishUpdate.reject(new Error("Save failed"));
    await saving;
  });
  expect(editor.editingRoutine).toEqual(other);
  expect(editor.editorProps!.draft.prompt).toBe(other.prompt);
  expect(editor.editorProps!.error).toBeNull();
  expect(editor.editorProps!.saving).toBe(false);
});

it("keeps a delayed one-shot validation error off a replacement draft", async () => {
  const pending = deferred<{ secret: null }>();
  ensureWebhookSecret.mockReturnValueOnce(pending.promise);
  act(() => editor.editRoutine({ ...routine, crons: ["@once"], webhookEnabled: true }));
  act(() => editor.editorProps!.onChange({ ...editor.editorProps!.draft, runAtLocal: "" }));
  let saving!: Promise<void>;
  act(() => {
    saving = editor.editorProps!.onSave() as unknown as Promise<void>;
  });
  expect(ensureWebhookSecret).toHaveBeenCalledOnce();
  act(() => editor.editRoutine({ ...routine, id: "routine-2" }));
  await act(async () => {
    pending.resolve({ secret: null });
    await saving;
  });
  expect(editor.editorProps!.error).toBeNull();
  expect(editor.editorProps!.saving).toBe(false);
});
