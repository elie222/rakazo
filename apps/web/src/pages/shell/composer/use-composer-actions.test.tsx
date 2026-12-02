// @vitest-environment jsdom

import type { Bot, ComputerStatus, Me, ThreadMessage, ThreadSnapshot } from "@rakazo/contracts";
import { MAX_REPLY_QUOTES, THREAD_MESSAGE_TEXT_MAX_LENGTH } from "@rakazo/contracts";
import { deferred, flush as flushTimer } from "@rakazo/core/test-async";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { composerHoldsUnsavedWork } from "../../../lib/composer/composer-draft";
import type { PageSession } from "../../../lib/pages/pages";
import { createPageSession } from "../../../lib/pages/pages";
import { createQueryRoot } from "../../../lib/query/query-root.test-support";
import type { createSpaceRpc } from "../../../lib/query/rpc";
import { composerQuoteCards } from "./composer-quotes";
import { QuoteStrips } from "./quote-cards";
import { useComposerActions } from "./use-composer-actions";

vi.mock("@lingui/react/macro", () => {
  // One t per module, like the real catalog: a new t per render would recreate
  // every callback and hide stale-closure bugs.
  const t = (parts: TemplateStringsArray, ...values: unknown[]) =>
    parts.reduce((text, part, index) => `${text}${index > 0 ? values[index - 1] : ""}${part}`, "");
  return { useLingui: () => ({ t, i18n: { locale: "en" } }) };
});
vi.mock("../../../lib/query/rpc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../lib/query/rpc")>()),
  rpcForSpace: () => rpc,
  createSpaceRpc: () => rpc,
}));
vi.mock("../../../lib/composer/prepare-image", () => ({
  canPrepareImage: () => false,
  prepareImage: async (file: File) => file,
}));

type Rpc = {
  routines: { testRun: ReturnType<typeof vi.fn> };
  artifacts: { create: ReturnType<typeof vi.fn> };
  threads: {
    get: ReturnType<typeof vi.fn>;
    send: ReturnType<typeof vi.fn>;
    sendWithRoutines: ReturnType<typeof vi.fn>;
    retry: ReturnType<typeof vi.fn>;
  };
};

let rpc: Rpc;
let me: Me | null;
let navigate: ReturnType<typeof vi.fn>;
let root: ReturnType<typeof createQueryRoot>;
let latest: ReturnType<typeof useComposerActions>;
let pageSession: PageSession;
let activeChat: string;
let refreshThread: (id: string) => Promise<ThreadSnapshot>;
let activeSnapshot: ThreadSnapshot | null;
// One stable ref object per value, like the real Shell: a fresh object per
// render would leave stale closures reading the previous chat. The same goes
// for the plain functions; a fresh arrow per render would recreate callbacks.
const activeBotId = ref<string | undefined>(undefined);
const activeGroupId = ref<string | undefined>(undefined);
const botsRef = ref<Bot[]>([]);
const terminalRunReceipts = ref(new Set<string>());
const computerRef = ref<ComputerStatus | null>(null);
const refreshBots = async () => undefined;
const updateSnapshot = () => undefined;
const commitComputer = () => undefined;
const clearReadBoundary = () => undefined;
const flushPendingBrowserNotifications = () => undefined;
const refreshThreadRef = ref((id: string) => refreshThread(id));

function ref<T>(current: T) {
  return { current };
}

function Harness({ extras, strips }: { extras?: Record<string, unknown>; strips?: boolean }) {
  latest = useComposerActions({
    ...extras,
    rpc: rpc as unknown as ReturnType<typeof createSpaceRpc>,
    pageSession,
    activeId: activeChat,
    inGroup: false,
    groupId: undefined,
    activeBotId,
    activeGroupId,
    botsRef,
    bootstrapMe: me,
    activeSnapshot,
    navigate: navigate as never,
    refreshBots,
    refreshThreadRef,
    refreshGroupThreadRef: ref(async () => ({}) as ThreadSnapshot),
    updateSnapshot,
    terminalRunReceipts,
    computerRef,
    commitComputer,
    clearReadBoundary,
    flushPendingBrowserNotifications,
  } as Parameters<typeof useComposerActions>[0]);
  if (!strips) return null;
  return (
    <QuoteStrips
      cards={composerQuoteCards(
        latest.replyTarget,
        latest.replyQuote,
        latest.replyQuoteComment,
        latest.extraQuotes,
        latest.replyQuoteId,
      )}
      onCancel={latest.clearReply}
      onRemove={latest.removeQuote}
      onSetComment={latest.setQuoteComment}
      focusField={() => undefined}
    />
  );
}

function switchChat(activeId: string) {
  activeChat = activeId;
  activeBotId.current = activeId;
  act(() => root.render(<Harness />));
}

async function flush() {
  await act(async () => {
    for (let i = 0; i < 20; i++) await flushTimer();
  });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  me = null;
  navigate = vi.fn();
  activeChat = "bot-1";
  refreshThread = async () => ({}) as ThreadSnapshot;
  activeSnapshot = null;
  activeBotId.current = activeChat;
  activeGroupId.current = undefined;
  botsRef.current = [];
  terminalRunReceipts.current = new Set();
  computerRef.current = null;
  pageSession = createPageSession();
  rpc = {
    routines: { testRun: vi.fn() },
    artifacts: { create: vi.fn() },
    threads: { get: vi.fn(), send: vi.fn(), sendWithRoutines: vi.fn(), retry: vi.fn() },
  };
  root = createQueryRoot(document.createElement("div"));
  act(() => root.render(<Harness />));
});

afterEach(() => {
  act(() => root.unmount());
  localStorage.clear();
});

it.each([undefined, 1, 8])(
  "uses the server attachment count with a fallback (%s)",
  (maxAttachmentsPerMessage) => {
    me = { maxAttachmentsPerMessage } as Me;
    act(() => root.render(<Harness />));
    const files = Array.from(
      { length: 9 },
      (_, i) => new File(["a"], `${i}.txt`, { type: "text/plain" }),
    );
    act(() => {
      latest.onAttachmentPick(files);
    });
    const limit = maxAttachmentsPerMessage ?? 4;
    expect(latest.activePendingAttachments).toHaveLength(limit);
    expect(latest.attachmentNotice).toContain(`max ${limit} attachments`);
  },
);

it("removes only the picked attachment when name, size and date match another", () => {
  // Two picks of equal metadata used to derive the same id, so removing one dropped both.
  const fileA = new File(["a"], "a.txt", { type: "text/plain", lastModified: 100 });
  const fileB = new File(["b"], "a.txt", { type: "text/plain", lastModified: 100 });
  act(() => void latest.onAttachmentPick([fileA]));
  act(() => void latest.onAttachmentPick([fileB]));
  const first = latest.activePendingAttachments[0]!;
  const second = latest.activePendingAttachments[1]!;
  expect(first.id).not.toBe(second.id);
  act(() => latest.removeAttachment(first));
  expect(latest.activePendingAttachments).toEqual([second]);
});

it("keeps an attachment added while a send is in flight", async () => {
  const fileA = new File(["a"], "a.txt", { type: "text/plain" });
  const fileB = new File(["b"], "b.txt", { type: "text/plain" });
  rpc.artifacts.create.mockImplementation(async ({ name }: { name: string }) => ({
    id: `artifact-${name}`,
  }));
  const held = deferred<{ runId: string; taskId: string }>();
  rpc.threads.send.mockReturnValue(held.promise);
  act(() => void latest.onAttachmentPick([fileA]));

  let sent!: Promise<boolean>;
  act(() => {
    sent = latest.sendMessage("", [], "nonce-1");
  });
  await flush();
  act(() => void latest.onAttachmentPick([fileB]));
  held.resolve({ runId: "run-1", taskId: "task-1" });
  await act(async () => void (await sent));

  expect(rpc.threads.send).toHaveBeenCalledWith(
    expect.objectContaining({ artifactIds: ["artifact-a.txt"] }),
  );
  expect(latest.activePendingAttachments.map((pending) => pending.file)).toEqual([fileB]);
});

it("discards a deleted chat's attachments with their previews and unsaved-work flag", () => {
  const file = new File(["a"], "photo.png", { type: "image/png" });
  const create = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:preview-a");
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
  try {
    act(() => void latest.onAttachmentPick([file]));
    expect(composerHoldsUnsavedWork()).toBe(true);
    act(() => latest.discardThreadAttachments("bot-1"));
    expect(latest.activePendingAttachments).toEqual([]);
    expect(revoke).toHaveBeenCalledWith("blob:preview-a");
    expect(composerHoldsUnsavedWork()).toBe(false);
  } finally {
    create.mockRestore();
    revoke.mockRestore();
  }
});

it("keeps an attachment and its preview when the chat is archived and restored", () => {
  const file = new File(["a"], "photo.png", { type: "image/png" });
  const create = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:preview-a");
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
  try {
    act(() => void latest.onAttachmentPick([file]));
    // Archiving drops the chat from the active roster and restore brings the
    // same id back. The roster-driven cleanup used to discard the file here;
    // only a confirmed deletion may.
    act(() => root.render(<Harness extras={{ rosterChatIds: new Set() }} />));
    switchChat("bot-2");
    switchChat("bot-1");
    const restored = latest.activePendingAttachments;
    expect(restored.map((pending) => pending.file)).toEqual([file]);
    expect(restored[0]!.previewUrl).toBe("blob:preview-a");
    expect(revoke).not.toHaveBeenCalled();
    expect(composerHoldsUnsavedWork()).toBe(true);
  } finally {
    create.mockRestore();
    revoke.mockRestore();
  }
});

it("previews only the images a browser shows inline", () => {
  const photo = new File(["a"], "photo.png", { type: "image/png" });
  const heic = new File(["a"], "IMG_0001.heic", { type: "image/heic" });
  const create = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:preview-a");
  try {
    act(() => void latest.onAttachmentPick([photo, heic]));
    expect(latest.activePendingAttachments.map((pending) => pending.previewUrl)).toEqual([
      "blob:preview-a",
      undefined,
    ]);
    expect(create).toHaveBeenCalledOnce();
  } finally {
    create.mockRestore();
  }
});

it("keeps unsent attachments when switching chats and back", () => {
  const file = new File(["a"], "photo.png", { type: "image/png" });
  const create = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:preview-a");
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
  try {
    act(() => void latest.onAttachmentPick([file]));
    const preview = latest.activePendingAttachments[0]!.previewUrl;
    expect(preview).toBe("blob:preview-a");
    switchChat("bot-2");
    expect(latest.activePendingAttachments).toEqual([]);
    switchChat("bot-1");
    const restored = latest.activePendingAttachments;
    expect(restored.map((pending) => pending.file)).toEqual([file]);
    expect(restored[0]!.previewUrl).toBe("blob:preview-a");
    expect(revoke).not.toHaveBeenCalled();
  } finally {
    create.mockRestore();
    revoke.mockRestore();
  }
});

it("does not send another chat's attachments from the open chat", async () => {
  const file = new File(["a"], "a.txt", { type: "text/plain" });
  act(() => void latest.onAttachmentPick([file]));
  switchChat("bot-2");
  rpc.threads.send.mockResolvedValue({ runId: "run-1", taskId: "task-1" });
  await act(async () => {
    await latest.sendMessage("hello", [], "nonce-2");
  });
  expect(rpc.artifacts.create).not.toHaveBeenCalled();
  expect(rpc.threads.send).toHaveBeenCalledWith(
    expect.objectContaining({ text: "hello", artifactIds: undefined }),
  );
  switchChat("bot-1");
  expect(latest.activePendingAttachments.map((pending) => pending.file)).toEqual([file]);
});

const digest = { kind: "routine" as const, id: "routine-1", name: "digest" };
const review = { kind: "routine" as const, id: "routine-2", name: "review" };

async function send(text: string, mentions: (typeof digest)[]) {
  let accepted!: boolean;
  await act(async () => {
    accepted = await latest.sendMessage(text, mentions, "nonce-1");
  });
  return accepted;
}

it("sends text and routines as one request and gives the draft back when it fails", async () => {
  // Before, the routines ran on their own first, so a failed text send could not be retried.
  rpc.routines.testRun.mockResolvedValue({ runId: "routine-run" });
  rpc.threads.send.mockRejectedValue(new Error("offline"));
  rpc.threads.sendWithRoutines.mockRejectedValue(new Error("offline"));

  expect(await send("@digest @review and the notes", [digest, review])).toBe(false);

  expect(rpc.routines.testRun).not.toHaveBeenCalled();
  expect(rpc.threads.send).not.toHaveBeenCalled();
  expect(rpc.threads.sendWithRoutines).toHaveBeenCalledTimes(1);
  expect(rpc.threads.sendWithRoutines).toHaveBeenCalledWith(
    expect.objectContaining({
      botId: "bot-1",
      clientNonce: "nonce-1",
      routineIds: ["routine-1", "routine-2"],
      text: expect.stringContaining("and the notes"),
    }),
  );
});

it("clears the draft once the send with routines is accepted", async () => {
  rpc.threads.sendWithRoutines.mockResolvedValue({
    routineRunIds: ["routine-run"],
    send: { runId: "run-1", taskId: "task-1", seq: 1 },
  });

  expect(await send("@digest and the notes", [digest])).toBe(true);
  expect(rpc.threads.sendWithRoutines).toHaveBeenCalledTimes(1);
});

it("runs routines without text in one request", async () => {
  rpc.routines.testRun.mockImplementation(async ({ routineId }: { routineId: string }) => {
    if (routineId === review.id) throw new Error("offline");
    return { runId: "routine-run" };
  });
  rpc.threads.sendWithRoutines.mockRejectedValueOnce(new Error("offline"));

  expect(await send("@digest @review", [digest, review])).toBe(false);
  expect(rpc.routines.testRun).not.toHaveBeenCalled();
  expect(rpc.threads.sendWithRoutines).toHaveBeenCalledWith({
    botId: "bot-1",
    clientNonce: "nonce-1",
    routineIds: ["routine-1", "routine-2"],
  });

  rpc.threads.sendWithRoutines.mockResolvedValueOnce({ routineRunIds: ["a", "b"] });
  expect(await send("@digest @review", [digest, review])).toBe(true);
  expect(rpc.threads.send).not.toHaveBeenCalled();
});

it("counts a routines-only send as sent when its follow-up refresh fails", async () => {
  rpc.threads.sendWithRoutines.mockResolvedValue({ routineRunIds: ["routine-run"] });
  // The routine is already running; only the thread read that follows the send fails.
  refreshThread = () => Promise.reject(new TypeError("Failed to fetch"));

  expect(await send("@digest", [digest])).toBe(true);

  expect(latest.sendError).toBeNull();
});

it("opens a mentioned group without running anything", async () => {
  const team = { kind: "group" as const, id: "group-2", name: "Team" };
  let accepted!: boolean;
  await act(async () => {
    accepted = await latest.sendMessage("@Team", [team], "nonce-1");
  });

  expect(accepted).toBe(true);
  expect(navigate).toHaveBeenCalledWith("/app/g/group-2");
  expect(rpc.threads.sendWithRoutines).not.toHaveBeenCalled();
  expect(rpc.threads.send).not.toHaveBeenCalled();
});

it.each(["bot-2", "bot-1"])(
  "keeps the selected chat %s when a group send finishes late",
  async (selectedChat) => {
    const team = { kind: "group" as const, id: "group-2", name: "Team" };
    const response = deferred<{ runId: string; taskId: string; seq: number }>();
    rpc.threads.send.mockReturnValueOnce(response.promise);
    let submitted!: Promise<boolean>;
    act(() => {
      submitted = latest.sendMessage("@Team hi all", [team], "nonce-1");
    });
    expect(rpc.threads.send).toHaveBeenCalledWith(expect.objectContaining({ groupId: "group-2" }));
    switchChat("bot-2");
    if (selectedChat !== "bot-2") switchChat(selectedChat);
    await act(async () => {
      response.resolve({ runId: "run-1", taskId: "task-1", seq: 1 });
      expect(await submitted).toBe(true);
    });
    expect(navigate).not.toHaveBeenCalled();
  },
);

it("asks the chat to follow on submit, before the send lands", async () => {
  const held = deferred<{ runId: string; taskId: string }>();
  rpc.threads.send.mockReturnValue(held.promise);
  let sent!: Promise<boolean>;
  act(() => {
    sent = latest.sendMessage("hello", [], "nonce-1");
  });
  expect(latest.sentCount).toBe(1);
  held.resolve({ runId: "run-1", taskId: "task-1" });
  await act(async () => void (await sent));
  expect(latest.sentCount).toBe(1);

  rpc.threads.sendWithRoutines.mockResolvedValue({ routineRunIds: ["routine-run"] });
  expect(await send("@digest", [digest])).toBe(true);
  expect(rpc.threads.sendWithRoutines).toHaveBeenCalledWith(
    expect.not.objectContaining({ text: expect.anything() }),
  );
  expect(latest.sentCount).toBe(2);
});

it("names the open page only on text the chat itself sends", async () => {
  pageSession.dock.set({ page: { id: "p1", title: "Sales" } });
  const team = { kind: "group" as const, id: "group-2", name: "Team" };
  rpc.threads.sendWithRoutines.mockResolvedValue({ routineRunIds: ["routine-run"] });
  rpc.threads.send.mockResolvedValue(null);

  expect(await send("@digest", [digest])).toBe(true);
  expect(rpc.threads.sendWithRoutines).toHaveBeenLastCalledWith({
    botId: "bot-1",
    clientNonce: "nonce-1",
    routineIds: ["routine-1"],
  });
  await act(async () => void (await latest.sendMessage("@Team", [team], "nonce-2")));
  expect(navigate).toHaveBeenLastCalledWith("/app/g/group-2");
  expect(rpc.threads.send).not.toHaveBeenCalled();

  await act(async () => void (await latest.sendMessage("@Team hi all", [team], "nonce-3")));
  expect(rpc.threads.send).toHaveBeenLastCalledWith(
    expect.objectContaining({ groupId: "group-2", text: "hi all" }),
  );

  await send("bigger", []);
  expect(rpc.threads.send).toHaveBeenLastCalledWith(
    expect.objectContaining({ botId: "bot-1", text: "[Sales](page:p1)\nbigger" }),
  );
  await send("@digest and notes", [digest]);
  expect(rpc.threads.sendWithRoutines).toHaveBeenLastCalledWith(
    expect.objectContaining({ botId: "bot-1", text: "[Sales](page:p1)\nand notes" }),
  );
});

it("reuses an attachment's upload nonce across send retries", async () => {
  const file = new File(["a"], "a.txt", { type: "text/plain" });
  rpc.artifacts.create.mockResolvedValue({ id: "artifact-1" });
  rpc.threads.send.mockRejectedValueOnce(new Error("offline"));
  act(() => void latest.onAttachmentPick([file]));

  await act(async () => void (await latest.sendMessage("hello", [], "nonce-1")));
  // The failed send keeps its attachment; an edited draft retries under a new
  // send nonce and must still reach the artifact the first upload created.
  expect(await latest.sendMessage("hello again", [], "nonce-2")).toBe(true);

  expect(rpc.artifacts.create).toHaveBeenCalledTimes(2);
  const firstCall = rpc.artifacts.create.mock.calls[0]![0] as { clientNonce?: string };
  const retryCall = rpc.artifacts.create.mock.calls[1]![0] as { clientNonce?: string };
  expect(firstCall.clientNonce).toBe(retryCall.clientNonce);
  expect(firstCall.clientNonce).toContain("bot-1");
  expect(rpc.threads.send).toHaveBeenLastCalledWith(
    expect.objectContaining({ artifactIds: ["artifact-1"] }),
  );
});

function replyCandidate(id: string): ThreadMessage {
  return { id, role: "user", blocks: [] } as unknown as ThreadMessage;
}

it("keeps a reply picked while an older message send is in flight", async () => {
  act(() => latest.replyToMessage(replyCandidate("m-1")));
  const held = deferred<{ runId: string; taskId: string }>();
  rpc.threads.send.mockReturnValue(held.promise);
  let sent!: Promise<boolean>;
  act(() => {
    sent = latest.sendMessage("hello", [], "nonce-1");
  });
  await flush();
  const pickedMeanwhile = replyCandidate("m-2");
  act(() => latest.addQuote(pickedMeanwhile, "picked while sending"));

  held.resolve({ runId: "run-1", taskId: "task-1" });
  await act(async () => void (await sent));

  expect(rpc.threads.send).toHaveBeenCalledWith(
    expect.objectContaining({ replyToMessageId: "m-1" }),
  );
  expect(latest.replyTarget).toBe(pickedMeanwhile);
});

it("keeps a reply picked while a routines-only send is in flight", async () => {
  act(() => latest.replyToMessage(replyCandidate("m-1")));
  const held = deferred<{ routineRunIds: string[] }>();
  rpc.threads.sendWithRoutines.mockReturnValue(held.promise);
  let sent!: Promise<boolean>;
  act(() => {
    sent = latest.sendMessage("@digest", [digest], "nonce-1");
  });
  await flush();
  const pickedMeanwhile = replyCandidate("m-2");
  act(() => latest.replyToMessage(pickedMeanwhile));

  held.resolve({ routineRunIds: ["routine-run"] });
  await act(async () => void (await sent));

  expect(latest.replyTarget).toBe(pickedMeanwhile);
});

it("clears the reply a finished send used when no newer one was picked", async () => {
  act(() => latest.replyToMessage(replyCandidate("m-1")));
  rpc.threads.send.mockResolvedValue({ runId: "run-1", taskId: "task-1" });

  await act(async () => void (await latest.sendMessage("hello", [], "nonce-1")));

  expect(latest.replyTarget).toBeNull();
});

it("keeps a newer excerpt of the same message picked while its older send is in flight", async () => {
  const message = replyCandidate("m-1");
  act(() => latest.addQuote(message, "first excerpt"));
  const held = deferred<{ runId: string; taskId: string }>();
  rpc.threads.send.mockReturnValue(held.promise);
  let sent!: Promise<boolean>;
  act(() => {
    sent = latest.sendMessage("hello", [], "nonce-1");
  });
  await flush();
  // Re-arming the same message object with a different excerpt must read as
  // a newer pick, not as the reply the in-flight send still holds.
  act(() => latest.addQuote(message, "second excerpt"));

  held.resolve({ runId: "run-1", taskId: "task-1" });
  await act(async () => void (await sent));

  expect(latest.replyTarget).toBe(message);
  expect(latest.replyQuote).toBe("second excerpt");
});

describe("stacked quotes", () => {
  const first = replyCandidate("m-1");
  const second = replyCandidate("m-2");

  it("keeps the same excerpt picked again after removing it while its send is in flight", async () => {
    act(() => latest.addQuote(first, "one"));
    const held = deferred<{ runId: string; taskId: string }>();
    rpc.threads.send.mockReturnValue(held.promise);
    let sent!: Promise<boolean>;
    act(() => {
      sent = latest.sendMessage("hello", [], "nonce-1");
    });
    await flush();
    act(() => latest.removeQuote(0));
    act(() => latest.addQuote(replyCandidate("m-1"), "one"));

    held.resolve({ runId: "run-1", taskId: "task-1" });
    await act(async () => void (await sent));

    expect(latest.replyTarget?.id).toBe("m-1");
    expect(latest.replyQuote).toBe("one");
  });

  it("stacks a second selection under the first instead of replacing it", () => {
    act(() => latest.addQuote(first, "one"));
    act(() => latest.addQuote(second, "two"));

    expect(latest.replyTarget).toBe(first);
    expect(latest.replyQuote).toBe("one");
    expect(latest.extraQuotes).toMatchObject([{ message: second, text: "two" }]);
  });

  it("ignores a selection that is already stacked", () => {
    act(() => latest.addQuote(first, "one"));
    act(() => latest.addQuote(first, "one"));
    act(() => latest.addQuote(second, "two"));
    act(() => latest.addQuote(second, "two"));

    expect(latest.extraQuotes.map((quote) => quote.text)).toEqual(["two"]);
  });

  it("promotes the next quote when the first is removed, and clears the reply with the last", () => {
    act(() => latest.addQuote(first, "one"));
    act(() => latest.addQuote(second, "two"));
    act(() => latest.addQuote(first, "three"));

    act(() => latest.removeQuote(1));
    expect(latest.extraQuotes.map((quote) => quote.text)).toEqual(["three"]);

    act(() => latest.removeQuote(0));
    expect(latest.replyTarget).toBe(first);
    expect(latest.replyQuote).toBe("three");
    expect(latest.extraQuotes).toEqual([]);

    act(() => latest.removeQuote(0));
    expect(latest.replyTarget).toBeNull();
    expect(latest.replyQuote).toBeNull();
  });

  it("sends every quote with its comment, in the order picked, and clears the stack", async () => {
    act(() => latest.addQuote(first, "one"));
    act(() => latest.addQuote(second, "two"));
    act(() => latest.setQuoteComment(0, "  why one  "));
    act(() => latest.setQuoteComment(1, "why two"));
    rpc.threads.send.mockResolvedValue({ runId: "run-1", taskId: "task-1" });

    await act(async () => void (await latest.sendMessage("both", [], "nonce-1")));

    expect(rpc.threads.send).toHaveBeenCalledWith(
      expect.objectContaining({
        replyToMessageId: "m-1",
        replyQuote: "one",
        replyQuoteComment: "why one",
        extraReplyQuotes: [{ messageId: "m-2", text: "two", comment: "why two" }],
      }),
    );
    expect(latest.replyTarget).toBeNull();
    expect(latest.extraQuotes).toEqual([]);
  });

  it("refuses a send whose quotes and comments pass the message limit, and keeps them", async () => {
    act(() => latest.addQuote(first, "one"));
    act(() => latest.setQuoteComment(0, "abc"));
    // "one" and its comment take 6 characters of the room the text has.
    const text = "a".repeat(THREAD_MESSAGE_TEXT_MAX_LENGTH - 5);
    await act(async () => void (await latest.sendMessage(text, [], "nonce-1")));
    expect(latest.sendError).toBe("Messages can be up to 100,000 characters.");
    expect(rpc.threads.send).not.toHaveBeenCalled();
    expect(latest.replyQuote).toBe("one");
  });

  it("refuses a quote past the cap and says why", () => {
    for (let index = 0; index < MAX_REPLY_QUOTES; index++)
      act(() => latest.addQuote(replyCandidate(`m-x${index}`), "two"));
    expect(latest.extraQuotes).toHaveLength(MAX_REPLY_QUOTES - 1);
    expect(latest.sendError).toBeNull();
    act(() => latest.addQuote(second, "two"));
    expect(latest.extraQuotes).toHaveLength(MAX_REPLY_QUOTES - 1);
    expect(latest.sendError).toBe(`A reply can quote up to ${MAX_REPLY_QUOTES} passages.`);
  });

  it("drops every quote a send carried and keeps the ones stacked after it", async () => {
    const third = replyCandidate("m-3");
    act(() => latest.addQuote(first, "one"));
    act(() => latest.addQuote(second, "two"));
    const held = deferred<{ runId: string; taskId: string }>();
    rpc.threads.send.mockReturnValue(held.promise);
    let sent!: Promise<boolean>;
    act(() => {
      sent = latest.sendMessage("hello", [], "nonce-1");
    });
    await flush();
    act(() => latest.addQuote(third, "three"));
    act(() => latest.addQuote(first, "four"));

    held.resolve({ runId: "run-1", taskId: "task-1" });
    await act(async () => void (await sent));

    expect(rpc.threads.send.mock.calls[0]![0]).toEqual(
      expect.objectContaining({
        replyQuote: "one",
        extraReplyQuotes: [{ messageId: "m-2", text: "two" }],
      }),
    );
    expect(latest.replyTarget).toBe(third);
    expect(latest.replyQuote).toBe("three");
    expect(latest.extraQuotes).toMatchObject([{ message: first, text: "four" }]);
  });

  it("keeps the whole stack when the send fails and sends it all on the retry", async () => {
    act(() => latest.addQuote(first, "one"));
    act(() => latest.addQuote(second, "two"));
    act(() => latest.setQuoteComment(0, "why one"));
    act(() => latest.setQuoteComment(1, "why two"));
    rpc.threads.send.mockRejectedValueOnce(new Error("offline"));

    expect(await send("hello", [])).toBe(false);
    expect(latest.sendError).toContain("offline");
    expect(latest.replyTarget).toBe(first);
    expect(latest.replyQuote).toBe("one");
    expect(latest.replyQuoteComment).toBe("why one");
    expect(latest.extraQuotes).toMatchObject([
      { message: second, text: "two", comment: "why two" },
    ]);

    rpc.threads.send.mockResolvedValueOnce({ runId: "run-1", taskId: "task-1" });
    expect(await send("hello", [])).toBe(true);
    for (const [payload] of rpc.threads.send.mock.calls) {
      expect(payload).toEqual(
        expect.objectContaining({
          clientNonce: "nonce-1",
          replyToMessageId: "m-1",
          replyQuote: "one",
          replyQuoteComment: "why one",
          extraReplyQuotes: [{ messageId: "m-2", text: "two", comment: "why two" }],
        }),
      );
    }
    expect(latest.replyTarget).toBeNull();
    expect(latest.extraQuotes).toEqual([]);
  });

  it("sends the chosen stack, not the open page's card, and then clears it", async () => {
    // The open page's card takes the reply only when the user picked none (pageReply).
    pageSession.dock.set({ page: { id: "p1", title: "Sales" } });
    activeSnapshot = {
      messages: [{ id: "card", role: "bot", blocks: [{ kind: "page", pageId: "p1" }] }],
    } as unknown as ThreadSnapshot;
    act(() => root.render(<Harness />));
    act(() => latest.addQuote(first, "one"));
    act(() => latest.addQuote(second, "two"));
    rpc.threads.send.mockResolvedValue({ runId: "run-1", taskId: "task-1" });

    expect(await send("about these", [])).toBe(true);

    const [payload] = rpc.threads.send.mock.calls[0]!;
    expect(payload).toEqual(
      expect.objectContaining({
        text: "about these",
        replyToMessageId: "m-1",
        replyQuote: "one",
        extraReplyQuotes: [{ messageId: "m-2", text: "two" }],
      }),
    );
    expect(payload.fromPage).toBeUndefined();
    expect(latest.replyTarget).toBeNull();
    expect(latest.extraQuotes).toEqual([]);
  });

  it("keeps the stack through a routines-only send, which carries no reply", async () => {
    act(() => latest.addQuote(first, "one"));
    act(() => latest.addQuote(second, "two"));
    rpc.threads.sendWithRoutines.mockResolvedValue({ routineRunIds: ["routine-run"] });

    expect(await send("@digest", [digest])).toBe(true);

    expect(rpc.threads.sendWithRoutines).toHaveBeenCalledWith({
      botId: "bot-1",
      clientNonce: "nonce-1",
      routineIds: ["routine-1"],
    });
    expect(latest.replyTarget).toBe(first);
    expect(latest.replyQuote).toBe("one");
    expect(latest.extraQuotes).toMatchObject([{ message: second, text: "two" }]);

    // The next message still carries every quote.
    rpc.threads.send.mockResolvedValue({ runId: "run-1", taskId: "task-1" });
    await act(async () => void (await latest.sendMessage("now the notes", [], "nonce-2")));
    expect(rpc.threads.send).toHaveBeenCalledWith(
      expect.objectContaining({
        replyToMessageId: "m-1",
        replyQuote: "one",
        extraReplyQuotes: [{ messageId: "m-2", text: "two" }],
      }),
    );
    expect(latest.replyTarget).toBeNull();
  });

  it.each([
    ["a message", "@Team look"],
    ["only the group chip", "@Team"],
  ])("leaves the stack to the chat switch when %s goes to a group", async (_case, draft) => {
    const team = { kind: "group" as const, id: "group-2", name: "Team" };
    act(() => latest.addQuote(first, "one"));
    act(() => latest.addQuote(second, "two"));
    rpc.threads.send.mockResolvedValue({ runId: "run-1", taskId: "task-1" });

    await act(async () => void (await latest.sendMessage(draft, [team], "nonce-1")));

    for (const [payload] of rpc.threads.send.mock.calls) {
      expect(payload).toEqual(expect.objectContaining({ groupId: "group-2" }));
      expect(payload.replyToMessageId).toBeUndefined();
      expect(payload.replyQuote).toBeUndefined();
      expect(payload.extraReplyQuotes).toBeUndefined();
    }
    expect(navigate).toHaveBeenCalledWith("/app/g/group-2");
    // Nothing went out with the quotes, so the send leaves them armed...
    expect(latest.replyQuote).toBe("one");
    expect(latest.extraQuotes).toMatchObject([{ message: second, text: "two" }]);
    // ...and opening the group drops them, as any chat switch does: quotes never cross chats.
    switchChat("group-2");
    expect(latest.replyTarget).toBeNull();
    expect(latest.extraQuotes).toEqual([]);
  });

  it("replaces the stack with a reply to a whole message", async () => {
    act(() => latest.addQuote(first, "one"));
    act(() => latest.addQuote(second, "two"));
    act(() => latest.replyToMessage(second));

    expect(latest.replyTarget).toBe(second);
    expect(latest.replyQuote).toBeNull();
    expect(latest.extraQuotes).toEqual([]);

    // A selection after it starts a new stack rather than reviving the old one.
    act(() => latest.addQuote(first, "three"));
    expect(latest.replyQuote).toBe("three");
    expect(latest.extraQuotes).toEqual([]);
  });

  it("drops the stack when the chat changes", () => {
    act(() => latest.addQuote(first, "one"));
    act(() => latest.addQuote(second, "two"));
    switchChat("bot-2");

    expect(latest.replyTarget).toBeNull();
    expect(latest.extraQuotes).toEqual([]);
  });
});

describe("quote comments", () => {
  const first = replyCandidate("m-1");
  const second = replyCandidate("m-2");
  const ok = { runId: "run-1", taskId: "task-1" };

  it("sets and clears a comment on the first quote and on a stacked one", () => {
    act(() => latest.addQuote(first, "one"));
    act(() => latest.addQuote(second, "two"));

    act(() => latest.setQuoteComment(0, "  lead note  "));
    act(() => latest.setQuoteComment(1, "second note"));
    expect(latest.replyQuoteComment).toBe("lead note");
    expect(latest.extraQuotes).toMatchObject([
      { message: second, text: "two", comment: "second note" },
    ]);

    act(() => latest.setQuoteComment(0, ""));
    act(() => latest.setQuoteComment(1, "   "));
    expect(latest.replyQuoteComment).toBeNull();
    expect(latest.extraQuotes[0]).not.toHaveProperty("comment");
  });

  it("promotes a comment with its quote when the first quote is removed", () => {
    act(() => latest.addQuote(first, "one"));
    act(() => latest.addQuote(second, "two"));
    act(() => latest.setQuoteComment(0, "lead note"));
    act(() => latest.setQuoteComment(1, "second note"));

    act(() => latest.removeQuote(0));

    expect(latest.replyQuote).toBe("two");
    expect(latest.replyQuoteComment).toBe("second note");
    expect(latest.extraQuotes).toEqual([]);
  });

  it("drops a sent quote whose comment was saved unchanged while its send was in flight", async () => {
    act(() => latest.addQuote(first, "one"));
    act(() => latest.addQuote(second, "two"));
    act(() => latest.setQuoteComment(1, "second note"));
    const held = deferred<typeof ok>();
    rpc.threads.send.mockReturnValue(held.promise);
    let sent!: Promise<boolean>;
    act(() => {
      sent = latest.sendMessage("hello", [], "nonce-1");
    });
    await flush();
    act(() => latest.setQuoteComment(1, " second note "));

    held.resolve(ok);
    await act(async () => void (await sent));

    expect(latest.replyTarget).toBeNull();
    expect(latest.extraQuotes).toEqual([]);
  });

  describe("cards only", () => {
    it("sends the quotes with no text of its own", async () => {
      act(() => latest.addQuote(first, "one"));
      act(() => latest.setQuoteComment(0, "just this"));
      rpc.threads.send.mockResolvedValue(ok);

      expect(await send("", [])).toBe(true);

      const [payload] = rpc.threads.send.mock.calls[0]!;
      expect(payload).toEqual(
        expect.objectContaining({
          replyToMessageId: "m-1",
          replyQuote: "one",
          replyQuoteComment: "just this",
        }),
      );
      expect(payload.text).toBeUndefined();
      expect(latest.replyTarget).toBeNull();
      expect(latest.replyQuoteComment).toBeNull();
    });

    it("still ignores an empty send with no cards", async () => {
      expect(await send("", [])).toBe(false);
      expect(await send("   ", [])).toBe(false);
      expect(rpc.threads.send).not.toHaveBeenCalled();
    });

    it("leaves routines on their own path when the cards have no words", async () => {
      act(() => latest.addQuote(first, "one"));
      rpc.threads.sendWithRoutines.mockResolvedValue({ routineRunIds: ["routine-run"] });

      expect(await send("@digest", [digest])).toBe(true);

      expect(rpc.threads.sendWithRoutines).toHaveBeenCalledWith({
        botId: "bot-1",
        clientNonce: "nonce-1",
        routineIds: ["routine-1"],
      });
      expect(latest.replyQuote).toBe("one");
    });
  });
});

it("clears a reply re-picked as a fresh object after a thread refresh", async () => {
  act(() => latest.replyToMessage(replyCandidate("m-1")));
  // A thread refresh replaces the message objects; picking the same message
  // again arms a fresh object with the same id and quote.
  activeSnapshot = { messages: [replyCandidate("m-1")] } as ThreadSnapshot;
  act(() => root.render(<Harness />));
  act(() => latest.replyToMessage(replyCandidate("m-1")));
  rpc.threads.send.mockResolvedValue({ runId: "run-1", taskId: "task-1" });

  await act(async () => void (await latest.sendMessage("hello", [], "nonce-1")));

  expect(rpc.threads.send).toHaveBeenCalledWith(
    expect.objectContaining({ replyToMessageId: "m-1" }),
  );
  expect(latest.replyTarget).toBeNull();
});

it("clears a quoted reply re-picked as a fresh object after a thread refresh", async () => {
  act(() => latest.addQuote(replyCandidate("m-1"), "same excerpt"));
  activeSnapshot = { messages: [replyCandidate("m-1")] } as ThreadSnapshot;
  act(() => root.render(<Harness />));
  act(() => latest.addQuote(replyCandidate("m-1"), "same excerpt"));
  rpc.threads.send.mockResolvedValue({ runId: "run-1", taskId: "task-1" });

  await act(async () => void (await latest.sendMessage("hello", [], "nonce-1")));

  expect(rpc.threads.send).toHaveBeenCalledWith(
    expect.objectContaining({ replyToMessageId: "m-1", replyQuote: "same excerpt" }),
  );
  expect(latest.replyTarget).toBeNull();
  expect(latest.replyQuote).toBeNull();
});

function failedReply(runId: string): ThreadSnapshot {
  return {
    run: {
      id: runId,
      status: "failed",
      trigger: "user",
      userId: "user-1",
      error: "terminated",
      retryable: true,
    },
  } as ThreadSnapshot;
}

function pendingRetry() {
  const retry = deferred<{ runId: string }>();
  rpc.threads.retry.mockReturnValue(retry.promise);
  return retry.reject;
}

it("offers no retry anywhere while one is in flight, then offers another chat's", async () => {
  me = { userId: "user-1" } as Me;
  activeSnapshot = failedReply("run-1");
  act(() => root.render(<Harness />));
  const reject = pendingRetry();
  act(() => void latest.retryRun?.());
  expect(latest.retryRun).toBeUndefined();

  activeSnapshot = failedReply("run-2");
  switchChat("bot-2");
  expect(latest.retryRun).toBeUndefined();
  reject(new Error("Conflict"));
  await flush();
  expect(latest.retryRun).toBeDefined();
  rpc.threads.retry.mockResolvedValue({ runId: "run-3" });
  act(() => void latest.retryRun?.());
  expect(rpc.threads.retry).toHaveBeenLastCalledWith({ botId: "bot-2", runId: "run-2" });
});

it("drops a late retry error once a newer failure is on screen", async () => {
  me = { userId: "user-1" } as Me;
  activeSnapshot = failedReply("run-1");
  act(() => root.render(<Harness />));
  const reject = pendingRetry();
  act(() => void latest.retryRun?.());

  activeSnapshot = failedReply("run-2");
  act(() => root.render(<Harness />));
  reject(new Error("Conflict"));
  await flush();
  expect(latest.sendError).toBeNull();
  expect(latest.displayedRunErrorId).toBe("run-2");
});

it("shows a retry error for the failure still on screen", async () => {
  me = { userId: "user-1" } as Me;
  activeSnapshot = failedReply("run-1");
  act(() => root.render(<Harness />));
  const reject = pendingRetry();
  act(() => void latest.retryRun?.());
  reject(new Error("Conflict"));
  await flush();
  expect(latest.sendError).toBeTruthy();
  expect(latest.retryRun).toBeUndefined();
});

it("holds the retry while a new message is sending", async () => {
  me = { userId: "user-1" } as Me;
  activeSnapshot = failedReply("run-1");
  const send = deferred<unknown>();
  rpc.threads.send.mockReturnValue(send.promise);
  act(() => root.render(<Harness />));
  expect(latest.retryRun).toBeDefined();
  act(() => void latest.sendMessage("Never mind.", [], "nonce-retry"));
  await flush();
  expect(latest.retryRun).toBeUndefined();
});

it("shows a text send at once and keeps it when the follow-up refresh fails", async () => {
  const reply = deferred<{ runId: string; taskId: string; seq: number }>();
  rpc.threads.send.mockReturnValue(reply.promise);
  activeSnapshot = { threadId: "t-1", messages: [] } as unknown as ThreadSnapshot;
  refreshThread = () => Promise.reject(new Error("offline"));
  let sent!: Promise<boolean>;
  act(() => {
    sent = latest.sendMessage("hello there", [], "nonce-1");
  });
  expect(latest.pendingSends).toEqual([
    { threadKey: "bot-1", clientNonce: "nonce-1", text: "hello there", afterSeq: -1 },
  ]);
  expect(latest.transcriptProps.transcript?.messages.map((message) => message.id)).toEqual([
    "pending:nonce-1",
  ]);

  reply.resolve({ runId: "run-1", taskId: "task-1", seq: 7 });
  await act(async () => void (await sent));
  await act(flushTimer);
  // Accepted but not yet in the chat: it stays until the stored message arrives.
  expect(latest.pendingSends).toEqual([
    {
      threadKey: "bot-1",
      clientNonce: "nonce-1",
      text: "hello there",
      afterSeq: -1,
      acceptedSeq: 7,
    },
  ]);
});

it("keeps every send of a quick run pending", async () => {
  rpc.threads.send
    .mockResolvedValueOnce({ runId: "run-1", taskId: "task-1", seq: 1 })
    .mockResolvedValueOnce({ runId: "run-2", taskId: "task-2", seq: 2 });
  await act(async () => void (await latest.sendMessage("first", [], "nonce-1")));
  await act(async () => void (await latest.sendMessage("second", [], "nonce-2")));
  expect(latest.pendingSends.map((pending) => [pending.text, pending.acceptedSeq])).toEqual([
    ["first", 1],
    ["second", 2],
  ]);
});

it("drops a text send that fails", async () => {
  const reply = deferred<never>();
  rpc.threads.send.mockReturnValue(reply.promise);
  let sent!: Promise<boolean>;
  act(() => {
    sent = latest.sendMessage("hello there", [], "nonce-1");
  });
  expect(latest.pendingSends.map((pending) => pending.text)).toEqual(["hello there"]);

  reply.reject(new Error("offline"));
  await act(async () => void (await sent));
  expect(await sent).toBe(false);
  expect(latest.pendingSends).toEqual([]);
});

it("refuses text over the message limit before any request and keeps the draft", async () => {
  rpc.threads.send.mockResolvedValue({ runId: "run-1", taskId: "task-1" });
  let accepted!: boolean;
  await act(async () => {
    accepted = await latest.sendMessage("a".repeat(THREAD_MESSAGE_TEXT_MAX_LENGTH + 1), [], "n-1");
  });
  expect(accepted).toBe(false);
  expect(rpc.threads.send).not.toHaveBeenCalled();
  expect(latest.sendError).toBe("Messages can be up to 100,000 characters.");
  expect(latest.pendingSends).toEqual([]);

  await act(async () => {
    accepted = await latest.sendMessage("a".repeat(THREAD_MESSAGE_TEXT_MAX_LENGTH), [], "n-2");
  });
  expect(accepted).toBe(true);
  expect(rpc.threads.send).toHaveBeenCalledTimes(1);
});

describe("quote strips on the real quote state", () => {
  let host: HTMLDivElement;
  const strips = () => [...host.querySelectorAll<HTMLElement>('[data-testid="quote-strip"]')];
  const stripPart = (index: number, testId: string) =>
    strips()[index]!.querySelector<HTMLElement>(`[data-testid="${testId}"]`)!;
  const editor = () => host.querySelector<HTMLTextAreaElement>("textarea")!;

  beforeEach(() => {
    act(() => root.unmount());
    host = document.body.appendChild(document.createElement("div"));
    root = createQueryRoot(host);
    act(() => root.render(<Harness strips />));
    act(() => latest.addQuote(replyCandidate("m-1"), "one"));
    act(() => latest.addQuote(replyCandidate("m-2"), "two"));
    act(() => latest.addQuote(replyCandidate("m-3"), "three"));
    act(() => stripPart(1, "quote-strip-edit").click());
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    act(() => {
      setValue?.call(editor(), "changed");
      editor().dispatchEvent(new Event("input", { bubbles: true }));
    });
  });
  afterEach(() => host.remove());

  it("removes the strip whose x took the click that saved its reply", () => {
    const remove = stripPart(1, "quote-strip-remove");

    act(() => remove.focus());
    act(() => remove.click());

    expect(latest.extraQuotes.map((quote) => quote.text)).toEqual(["three"]);
    expect(strips()).toHaveLength(2);
  });

  it("keeps the focus where it moved when leaving the field saves the reply", () => {
    const remove = stripPart(1, "quote-strip-remove");

    act(() => remove.focus());

    expect(latest.extraQuotes[0]?.comment).toBe("changed");
    expect(remove.isConnected).toBe(true);
    expect(document.activeElement).toBe(remove);
  });
});
