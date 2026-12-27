// @vitest-environment jsdom

import { i18n } from "@lingui/core";
import { generateMessageId } from "@lingui/message-utils/generateMessageId";
import { deferred } from "@rakazo/core/test-async";
import { act, Suspense, startTransition, use, useLayoutEffect } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { files as disk, failing } from "../../composer/composer-disk.test-support";
import {
  releaseIncomingShareFiles,
  retryIncomingShare,
  takeIncomingShare,
} from "../../composer/incoming-share";
import type { PickedAttachment } from "../../composer/pick-attachments";
import { pickDocuments, readDroppedFiles, readSharedFiles } from "../../composer/pick-attachments";
import { useIncomingShareImport, useThreadAttachments } from "./thread-attachments";

const sessionCaches = vi.hoisted(() => [] as Array<() => void>);
const fileDrop = vi.hoisted(() => ({
  onDrop: undefined as
    | undefined
    | ((drop: { files: unknown[]; skipped: Array<{ name: string; reason: string }> }) => void),
}));
vi.mock("../../api/api", () => ({ currentApiBase: () => "https://example.test" }));
vi.mock("../../api/session", () => ({
  registerSessionDiskCache: (clear: () => void) => sessionCaches.push(clear),
}));

vi.mock("../../composer/pick-attachments", () => ({
  pickDocuments: vi.fn(),
  pickFromLibrary: vi.fn(),
  readDroppedFiles: vi.fn(),
  readSharedFiles: vi.fn(),
  takePhoto: vi.fn(),
}));
vi.mock("../../composer/use-file-drop", () => ({
  useFileDrop: (_key: unknown, onDrop: NonNullable<typeof fileDrop.onDrop>) => {
    fileDrop.onDrop = onDrop;
  },
}));
vi.mock("../../composer/incoming-share", () => ({
  isIncomingShareCurrent: vi.fn(() => true),
  releaseIncomingShareFiles: vi.fn(),
  retryIncomingShare: vi.fn(),
  takeIncomingShare: vi.fn(),
}));
vi.mock("../../api/user-error", () => ({ errorText: (_: unknown, fallback: string) => fallback }));
vi.mock("../../platform/monitoring", () => ({ reportMobileError: vi.fn() }));

let root: Root;
let attachments: ReturnType<typeof useThreadAttachments>;
/** The import probe's state as last committed; a render React discards does not change it. */
let committedAttachments: ReturnType<typeof useThreadAttachments>;

/** A chat reopened after leaving it: a fresh screen instance on a fresh root. */
function mount(node: React.ReactNode) {
  root = createRoot(document.createElement("div"));
  act(() => root.render(node));
}

function unmount() {
  act(() => root.unmount());
}

function Probe({
  botId,
  draftScope,
  uploadConfig,
}: {
  botId: string;
  draftScope?: { apiBase: string; userId: string; threadKey: string };
  uploadConfig?: { maxUploadSizeBytes?: number; maxAttachmentsPerMessage?: number };
}) {
  attachments = useThreadAttachments({ botId, readOnly: false, uploadConfig, draftScope });
  return null;
}

const defaultUploadConfig = {};
const twoAttachments = { maxAttachmentsPerMessage: 2 };

function ImportProbe({
  botId,
  focused = true,
  uploadConfig = defaultUploadConfig,
}: {
  botId: string;
  focused?: boolean;
  uploadConfig?: { maxAttachmentsPerMessage?: number };
}) {
  attachments = useThreadAttachments({
    botId,
    readOnly: false,
    uploadConfig,
    draftScope: { apiBase: "https://example.test", userId: "user-1", threadKey: botId },
  });
  useIncomingShareImport({
    attachments,
    composerRef: { current: null },
    focused,
    readOnly: false,
    threadKey: botId,
    uploadConfig,
  });
  const current = attachments;
  useLayoutEffect(() => {
    committedAttachments = current;
  });
  return null;
}

function attachment(id: string, threadKey: string): PickedAttachment & { threadKey: string } {
  return { id, name: `${id}.txt`, mimeType: "text/plain", contentBase64: "aGk=", threadKey };
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.createElement("div"));
});

afterEach(() => {
  unmount();
  vi.unstubAllGlobals();
});

it("counts a read that settles before the next render against the attachment limit", async () => {
  function picked(id: string): PickedAttachment {
    return { id, name: `${id}.txt`, mimeType: "text/plain", contentBase64: "aGk=" };
  }
  function pending(id: string) {
    return { ...picked(id), threadKey: "bot-a" };
  }
  act(() => root.render(<Probe botId="bot-a" />));
  act(() => attachments.setPendingAttachments([pending("a1"), pending("a2"), pending("a3")]));
  type PickResult = {
    attachments: PickedAttachment[];
    skipped: Array<{ name: string; reason: string }>;
  };
  const settleFirst = deferred<PickResult>();
  const settleSecond = deferred<PickResult>();
  vi.mocked(pickDocuments).mockReturnValueOnce(settleFirst.promise);
  vi.mocked(pickDocuments).mockReturnValueOnce(settleSecond.promise);
  act(() => attachments.attachFrom("file"));
  act(() => attachments.attachFrom("file"));

  // Both reads settle in the same task, before React commits the first one's attachments.
  await act(async () => {
    settleFirst.resolve({ attachments: [picked("d1")], skipped: [] });
    settleSecond.resolve({ attachments: [picked("d2")], skipped: [] });
  });

  expect(attachments.activePendingAttachments.map((item) => item.id).sort()).toEqual([
    "a1",
    "a2",
    "a3",
    "d1",
  ]);
  // Before the fix there was no notice at all.
  expect(attachments.attachmentNotice).toBe("Skipped d2.txt (max 4 attachments)");
});

function attachText(text: string): boolean {
  let added = false;
  act(() => {
    added = attachments.attachText(text);
  });
  return added;
}

it("attaches text up to the limit and says when it cannot", () => {
  act(() => root.render(<Probe botId="bot-a" uploadConfig={{ maxAttachmentsPerMessage: 1 }} />));
  expect(attachText("naïve")).toBe(true);
  expect(attachments.activePendingAttachments).toMatchObject([
    { name: "pasted-text.txt", mimeType: "text/plain", contentBase64: "bmHDr3Zl" },
  ]);
  expect(attachText("more")).toBe(false);
  expect(attachments.activePendingAttachments).toHaveLength(1);
  expect(attachments.attachmentNotice).toContain("pasted-text.txt");
});

it("gives an unsent pasted document back once after the app was closed", () => {
  const scope = { apiBase: "https://example.test", userId: "user-9", threadKey: "bot:a:thread-1" };
  function restart(threadKey = scope.threadKey) {
    unmount();
    for (const clear of sessionCaches) clear();
    mount(<Probe botId="a" draftScope={{ ...scope, threadKey }} />);
  }
  mount(<Probe botId="a" draftScope={scope} />);
  expect(attachText("long text")).toBe(true);
  act(() =>
    attachments.setPendingAttachments((current) => [
      ...current,
      attachment("photo", scope.threadKey),
    ]),
  );
  const [pasted] = attachments.activePendingAttachments;

  restart("bot:a:thread-2");
  expect(attachments.activePendingAttachments).toEqual([]);
  restart();
  expect(attachments.activePendingAttachments).toEqual([pasted]);
  restart();
  expect(attachments.activePendingAttachments).toEqual([pasted]);

  // Sending and removing both take it out of the list.
  act(() => attachments.setPendingAttachments([]));
  restart();
  expect(attachments.activePendingAttachments).toEqual([]);
  expect([...disk.keys()].filter((path) => path.includes("pasted"))).toEqual([]);
});

it("saves a pasted document again only when it changed or could not be saved", () => {
  const scope = { apiBase: "https://example.test", userId: "user-9", threadKey: "bot:a:thread-3" };
  const saved = () => [...disk.keys()].filter((path) => path.includes("pasted"));
  mount(<Probe botId="a" draftScope={scope} />);
  attachText("long text");
  const [path] = saved();
  const write = vi.spyOn(disk, "set");
  act(() =>
    attachments.setPendingAttachments((current) => [
      ...current,
      attachment("photo", scope.threadKey),
    ]),
  );
  const [pasted, photo] = attachments.activePendingAttachments;
  act(() => attachments.moveAttachment(photo!.id, pasted!.id));
  expect(attachments.activePendingAttachments).toEqual([photo, pasted]);
  act(() => attachments.setPendingAttachments([pasted!]));
  expect(write).not.toHaveBeenCalled();
  write.mockRestore();
  expect(saved()).toEqual([path]);

  failing.remove = path!;
  act(() => attachments.setPendingAttachments([]));
  failing.remove = "";
  expect(saved()).toEqual([path]);
  act(() => attachments.setPendingAttachments([photo!]));
  expect(saved()).toEqual([]);
});

it("saves a pasted document again after the same chat, open twice, removed it", () => {
  const scope = { apiBase: "https://example.test", userId: "user-9", threadKey: "bot:a:thread-4" };
  const saved = () => [...disk.keys()].filter((path) => path.includes("pasted"));
  mount(<Probe botId="a" draftScope={scope} />);
  attachText("long text");
  const first = attachments;
  const second = createRoot(document.createElement("div"));
  act(() => second.render(<Probe botId="a" draftScope={scope} />));
  act(() => attachments.setPendingAttachments([]));
  expect(saved()).toEqual([]);

  act(() =>
    first.setPendingAttachments((current) => [...current, attachment("photo", scope.threadKey)]),
  );
  expect(saved()).toHaveLength(1);
  act(() => second.unmount());
});

it("refuses oversized text without encoding all of it", () => {
  act(() => root.render(<Probe botId="bot-a" uploadConfig={{ maxUploadSizeBytes: 3 }} />));
  const encode = vi.spyOn(TextEncoder.prototype, "encode");
  const base64 = vi.spyOn(Buffer, "from");
  for (const text of ["x".repeat(1_000), "éé"]) {
    expect(attachText(text)).toBe(false);
    expect(attachments.attachmentNotice).toContain("Kept in the message: pasted-text.txt");
  }
  expect(encode.mock.calls).toEqual([["xxxx"], ["éé"]]);
  expect(base64).not.toHaveBeenCalled();
  encode.mockRestore();
  base64.mockRestore();
  expect(attachText("aé")).toBe(true);
});

it("drops the notice about kept text once the message empties, but not one about files", async () => {
  act(() => root.render(<Probe botId="bot-a" uploadConfig={{ maxUploadSizeBytes: 3 }} />));
  attachText("too long");
  expect(attachments.attachmentNotice).toContain("Kept in the message");
  act(() => attachments.messageEmptied());
  expect(attachments.attachmentNotice).toBeNull();

  vi.mocked(pickDocuments).mockResolvedValueOnce({
    attachments: [],
    skipped: [{ name: "big.zip", reason: "over 25 MB" }],
  });
  await act(async () => attachments.attachFrom("file"));
  act(() => attachments.messageEmptied());
  expect(attachments.attachmentNotice).toContain("Skipped");
});

it("says in the person's language why an early paste was kept", () => {
  i18n.load("de", {
    [generateMessageId("{name} (chat still loading)")]: [["name"], " (Chat lädt noch)"],
  });
  i18n.activate("de");
  onTestFinished(() => i18n.activate("en"));
  act(() => root.render(<Probe botId="bot-a" />));
  act(() => attachments.keepEarlyPaste());
  expect(attachments.attachmentNotice).toContain("pasted-text.txt (Chat lädt noch)");
});

it("keeps the notice about an early paste when the bot's chat has loaded, not in another chat", () => {
  const show = (botId: string, threadKey: string) =>
    act(() => root.render(<Probe botId={botId} draftScope={scopes[threadKey]} />));
  const scope = { apiBase: "https://example.test", userId: "user-10" };
  const scopes = Object.fromEntries(
    ["bot:a", "bot:a:thread-1", "bot:b"].map((threadKey) => [threadKey, { ...scope, threadKey }]),
  );
  show("a", "bot:a");
  act(() => attachments.keepEarlyPaste());
  const notice = "Kept in the message: pasted-text.txt (chat still loading)";
  expect(attachments.attachmentNotice).toBe(notice);
  show("a", "bot:a:thread-1");
  expect(attachments.attachmentNotice).toBe(notice);
  show("b", "bot:b");
  expect(attachments.attachmentNotice).toBeNull();
});

it("refuses text over the size limit", () => {
  act(() => root.render(<Probe botId="bot-a" uploadConfig={{ maxUploadSizeBytes: 3 }} />));
  expect(attachText("four")).toBe(false);
  expect(attachments.attachmentNotice).toContain("pasted-text.txt");
});

it("moves an attachment without disturbing another chat's", () => {
  act(() => root.render(<Probe botId="bot-a" />));
  act(() =>
    attachments.setPendingAttachments([
      attachment("one", "bot-a"),
      attachment("other", "bot-b"),
      attachment("two", "bot-a"),
      attachment("three", "bot-a"),
    ]),
  );
  const order = () => attachments.activePendingAttachments.map(({ id }) => id);
  act(() => attachments.moveAttachment("one", "three"));
  expect(order()).toEqual(["two", "three", "one"]);
  act(() => attachments.moveAttachment("one", "two"));
  expect(order()).toEqual(["one", "two", "three"]);
  act(() => attachments.moveAttachment("one", "removed"));
  expect(order()).toEqual(["one", "two", "three"]);
  expect(attachments.pendingAttachments).toHaveLength(4);
});

it("never lands a file picked in a bot's shared chat in its private chat", async () => {
  const scope = (threadKey: string) => ({
    apiBase: "https://example.test",
    userId: "user-1",
    threadKey,
  });
  const picked = deferred<{
    attachments: PickedAttachment[];
    skipped: Array<{ name: string; reason: string }>;
  }>();
  vi.mocked(pickDocuments).mockReturnValueOnce(picked.promise);
  mount(<Probe botId="bot-mode" draftScope={scope("bot:bot-mode:shared")} />);
  act(() => attachments.attachFrom("file"));
  // The bot switches to private chats while the picker is open: same bot, another chat.
  act(() => root.render(<Probe botId="bot-mode" draftScope={scope("bot:bot-mode:private")} />));
  await act(async () => {
    picked.resolve({
      attachments: [{ id: "p1", name: "p1.txt", mimeType: "text/plain", contentBase64: "aGk=" }],
      skipped: [],
    });
  });
  expect(attachments.pendingAttachments).toEqual([]);
  expect(attachments.activePendingAttachments).toEqual([]);
});

it("keeps a chat's unsent attachments when the chat is left and reopened", () => {
  const scope = { apiBase: "https://example.test", userId: "user-1", threadKey: "bot-a" };
  mount(<Probe botId="bot-a" draftScope={scope} />);
  act(() => attachments.setPendingAttachments([attachment("a1", "bot-a")]));
  unmount();

  mount(<Probe botId="bot-a" draftScope={scope} />);

  expect(attachments.activePendingAttachments.map((item) => item.id)).toEqual(["a1"]);

  // Another chat, or another account in the same chat, starts without them.
  unmount();
  mount(<Probe botId="bot-b" draftScope={{ ...scope, threadKey: "bot-b" }} />);
  expect(attachments.activePendingAttachments).toEqual([]);
  unmount();
  mount(<Probe botId="bot-a" draftScope={{ ...scope, userId: "user-2" }} />);
  expect(attachments.activePendingAttachments).toEqual([]);
});

it("keeps the iOS share copy until its attachment is sent or removed", async () => {
  const files = [{ uri: "file:///group/a1.txt", name: "a1.txt", mimeType: "text/plain" }];
  vi.mocked(takeIncomingShare).mockReturnValueOnce({
    text: "",
    files,
    arrivedAt: Date.now(),
    generation: 1,
  });
  vi.mocked(readSharedFiles).mockResolvedValueOnce({
    attachments: [attachment("s1", "bot-c")],
    skipped: [],
    failedFiles: [],
    sources: [files[0]!.uri],
  });
  mount(<ImportProbe botId="bot-c" />);

  await act(async () => {});

  expect(attachments.activePendingAttachments.map((item) => item.id)).toEqual(["s1"]);
  expect(releaseIncomingShareFiles).toHaveBeenCalledWith([]);

  act(() =>
    attachments.setPendingAttachments((current) => current.filter((item) => item.id !== "s1")),
  );

  expect(releaseIncomingShareFiles).toHaveBeenCalledWith([
    { uri: "file:///group/a1.txt", name: "", mimeType: null },
  ]);
});

it("restores the destination chat's draft on a warm link to another chat", () => {
  const scope = (threadKey: string) => ({
    apiBase: "https://example.test",
    userId: "user-7",
    threadKey,
  });
  mount(<Probe botId="bot-b" draftScope={scope("bot-b")} />);
  act(() => attachments.setPendingAttachments([attachment("b1", "bot-b")]));
  unmount();

  mount(<Probe botId="bot-a" draftScope={scope("bot-a")} />);
  act(() => attachments.setPendingAttachments([attachment("a1", "bot-a")]));
  // A warm deep link reuses the mounted screen with the other chat's parameters.
  act(() => root.render(<Probe botId="bot-b" draftScope={scope("bot-b")} />));

  expect(attachments.activePendingAttachments.map((item) => item.id)).toEqual(["b1"]);
});

it("ignores a picker failure after switching chats", async () => {
  const picker = deferred<Read>();
  vi.mocked(pickDocuments).mockReturnValueOnce(picker.promise);
  mount(<Probe botId="first" />);
  act(() => attachments.attachFrom("file"));
  act(() => root.render(<Probe botId="second" />));
  await act(async () => picker.reject(new Error("Picker unavailable")));
  expect(attachments.attachmentNotice).toBeNull();
});

it("drops the skipped-file notice on a warm link to another chat", async () => {
  const scope = (threadKey: string) => ({
    apiBase: "https://example.test",
    userId: "user-8",
    threadKey,
  });
  vi.mocked(pickDocuments).mockResolvedValueOnce({
    attachments: [],
    skipped: [{ name: "big.zip", reason: "over 25 MB" }],
  });
  mount(<Probe botId="bot-a" draftScope={scope("bot-a")} />);
  await act(async () => attachments.attachFrom("file"));
  expect(attachments.attachmentNotice).not.toBeNull();

  act(() => root.render(<Probe botId="bot-b" draftScope={scope("bot-b")} />));

  expect(attachments.attachmentNotice).toBeNull();
});

it("bounds retained drafts for inactive chats, dropping the oldest", () => {
  const uploadConfig = { maxUploadSizeBytes: 3, maxAttachmentsPerMessage: 1 };
  const scope = (threadKey: string) => ({
    apiBase: "https://example.test",
    userId: "user-9",
    threadKey,
  });
  // "aGk=" carries 3 bytes, so two chats fill the 6-byte budget and the third drops the first.
  for (const bot of ["bot-x", "bot-y", "bot-z"]) {
    mount(<Probe botId={bot} draftScope={scope(bot)} uploadConfig={uploadConfig} />);
    act(() => attachments.setPendingAttachments([attachment(`${bot}-f`, bot)]));
    unmount();
  }

  mount(<Probe botId="bot-x" draftScope={scope("bot-x")} uploadConfig={uploadConfig} />);
  expect(attachments.activePendingAttachments).toEqual([]);
  unmount();
  mount(<Probe botId="bot-z" draftScope={scope("bot-z")} uploadConfig={uploadConfig} />);
  expect(attachments.activePendingAttachments.map((item) => item.id)).toEqual(["bot-z-f"]);
});

it("clears retained drafts and share copies on a session change", async () => {
  const files = [{ uri: "file:///group/s1.txt", name: "s1.txt", mimeType: "text/plain" }];
  vi.mocked(takeIncomingShare).mockReturnValueOnce({
    text: "",
    files,
    arrivedAt: Date.now(),
    generation: 1,
  });
  vi.mocked(readSharedFiles).mockResolvedValueOnce({
    attachments: [attachment("s1", "bot-d")],
    skipped: [],
    failedFiles: [],
    sources: [files[0]!.uri],
  });
  mount(<ImportProbe botId="bot-d" />);
  await act(async () => {});
  unmount();
  vi.mocked(releaseIncomingShareFiles).mockClear();

  expect(sessionCaches).toHaveLength(1);
  act(() => sessionCaches[0]!());

  mount(<ImportProbe botId="bot-d" />);
  await act(async () => {});
  expect(attachments.activePendingAttachments).toEqual([]);
  expect(releaseIncomingShareFiles).toHaveBeenCalledWith([
    { uri: "file:///group/s1.txt", name: "", mimeType: null },
  ]);
});

type Read = {
  attachments: PickedAttachment[];
  skipped: Array<{ name: string; reason: string }>;
};
function picked(id: string): PickedAttachment {
  return { id, name: `${id}.txt`, mimeType: "text/plain", contentBase64: "aGk=" };
}
/** A share of two files whose read waits until the returned function settles it. */
function slowShare() {
  const files = ["s1", "s2"].map((id) => ({
    uri: `file:///group/${id}.txt`,
    name: `${id}.txt`,
    mimeType: "text/plain",
  }));
  vi.mocked(takeIncomingShare).mockReturnValueOnce({
    text: "",
    files,
    arrivedAt: Date.now(),
    generation: 1,
  });
  let settle!: () => void;
  vi.mocked(readSharedFiles).mockReturnValueOnce(
    new Promise((resolve) => {
      settle = () =>
        resolve({
          attachments: [picked("s1"), picked("s2")],
          skipped: [],
          failedFiles: [],
          sources: files.map((file) => file.uri),
        });
    }),
  );
  return { files, settle: () => settle() };
}

it("checks for a share when the already mounted chat regains focus", () => {
  mount(<ImportProbe botId="bot-share-focus" focused={false} />);
  expect(takeIncomingShare).not.toHaveBeenCalled();
  act(() => root.render(<ImportProbe botId="bot-share-focus" />));
  expect(takeIncomingShare).toHaveBeenCalledExactlyOnceWith("bot-share-focus");
});

it("holds a share import to the attachment limit when a picker opened before it settles first", async () => {
  const settlePicker = deferred<Read>();
  vi.mocked(pickDocuments).mockReturnValueOnce(settlePicker.promise);
  // The picker opens before the share is taken; the new limits then start the import.
  mount(<ImportProbe botId="bot-share-picker" />);
  act(() => attachments.attachFrom("file"));
  const share = slowShare();
  act(() => root.render(<ImportProbe botId="bot-share-picker" uploadConfig={twoAttachments} />));

  await act(async () =>
    settlePicker.resolve({ attachments: [picked("d1"), picked("d2")], skipped: [] }),
  );
  await act(async () => share.settle());

  expect(attachments.activePendingAttachments.map((item) => item.id)).toEqual(["d1", "d2"]);
  expect(attachments.attachmentNotice).toBe(
    "Skipped s1.txt (max 2 attachments), s2.txt (max 2 attachments)",
  );
  // Files left out by the limit give their share copies back.
  expect(releaseIncomingShareFiles).toHaveBeenLastCalledWith(share.files);
});

it("uses the current limit when an earlier picker finishes after a share", async () => {
  const picker = deferred<Read>();
  vi.mocked(pickDocuments).mockReturnValueOnce(picker.promise);
  mount(<ImportProbe botId="limit-change" />);
  act(() => attachments.attachFrom("file"));
  const share = slowShare();
  act(() => root.render(<ImportProbe botId="limit-change" uploadConfig={twoAttachments} />));

  await act(async () => share.settle());
  await act(async () => picker.resolve({ attachments: [picked("extra")], skipped: [] }));

  expect(attachments.activePendingAttachments.map((item) => item.id)).toEqual(["s1", "s2"]);
  expect(attachments.attachmentNotice).toContain("extra.txt (max 2 attachments)");
});

it("holds a share import to the attachment limit when files are dropped during it", async () => {
  const share = slowShare();
  mount(<ImportProbe botId="bot-share-drop" uploadConfig={twoAttachments} />);
  vi.mocked(readDroppedFiles).mockResolvedValueOnce({
    attachments: [picked("d1"), picked("d2")],
    skipped: [],
  });

  await act(async () => fileDrop.onDrop?.({ files: [], skipped: [] }));
  await act(async () => share.settle());

  expect(attachments.activePendingAttachments.map((item) => item.id)).toEqual(["d1", "d2"]);
  expect(attachments.attachmentNotice).toBe(
    "Skipped s1.txt (max 2 attachments), s2.txt (max 2 attachments)",
  );
});

it("keeps the share copy an earlier unsent attachment still uses when a later share overflows", async () => {
  const files = [{ uri: "file:///group/same.txt", name: "same.txt", mimeType: "text/plain" }];
  vi.mocked(takeIncomingShare).mockReturnValueOnce({
    text: "",
    files,
    arrivedAt: Date.now(),
    generation: 1,
  });
  vi.mocked(readSharedFiles).mockResolvedValueOnce({
    attachments: [picked("e1")],
    skipped: [],
    failedFiles: [],
    sources: [files[0]!.uri],
  });
  mount(<ImportProbe botId="bot-share-reuse" uploadConfig={twoAttachments} />);
  await act(async () => {});
  expect(attachments.activePendingAttachments.map((item) => item.id)).toEqual(["e1"]);
  unmount();

  // A later share reuses the file name, so its copy has the same URI as e1's.
  vi.mocked(takeIncomingShare).mockReturnValueOnce({
    text: "",
    files,
    arrivedAt: Date.now(),
    generation: 2,
  });
  let settle!: () => void;
  vi.mocked(readSharedFiles).mockReturnValueOnce(
    new Promise((resolve) => {
      settle = () =>
        resolve({
          attachments: [picked("s1")],
          skipped: [],
          failedFiles: [],
          sources: [files[0]!.uri],
        });
    }),
  );
  vi.mocked(releaseIncomingShareFiles).mockClear();
  mount(<ImportProbe botId="bot-share-reuse" uploadConfig={twoAttachments} />);
  vi.mocked(readDroppedFiles).mockResolvedValueOnce({ attachments: [picked("d1")], skipped: [] });
  // A dropped file takes the last slot while the share is read.
  await act(async () => fileDrop.onDrop?.({ files: [], skipped: [] }));
  await act(async () => settle());

  expect(attachments.activePendingAttachments.map((item) => item.id)).toEqual(["e1", "d1"]);
  expect(releaseIncomingShareFiles).not.toHaveBeenCalledWith(
    expect.arrayContaining([expect.objectContaining({ uri: files[0]!.uri })]),
  );
});

it("releases a reused share URI only after its last attachment leaves", async () => {
  const file = { uri: "file:///group/reused.txt", name: "reused.txt", mimeType: "text/plain" };
  for (const generation of [1, 2]) {
    vi.mocked(takeIncomingShare).mockReturnValueOnce({
      text: "",
      files: [file],
      arrivedAt: Date.now(),
      generation,
    });
    vi.mocked(readSharedFiles).mockResolvedValueOnce({
      attachments: [picked("copy-" + generation)],
      skipped: [],
      failedFiles: [],
      sources: [file.uri],
    });
    if (generation === 2) unmount();
    mount(<ImportProbe botId="two-owners" uploadConfig={twoAttachments} />);
    await act(async () => {});
  }
  expect(attachments.activePendingAttachments).toHaveLength(2);
  vi.mocked(releaseIncomingShareFiles).mockClear();
  act(() => attachments.setPendingAttachments((items) => items.slice(1)));
  expect(releaseIncomingShareFiles).not.toHaveBeenCalledWith(
    expect.arrayContaining([expect.objectContaining({ uri: file.uri })]),
  );
  act(() => attachments.setPendingAttachments([]));
  expect(releaseIncomingShareFiles).toHaveBeenCalledWith([
    expect.objectContaining({ uri: file.uri }),
  ]);
});

it("keeps a share whose read settles between a warm link's commit and its effects", async () => {
  const files = [{ uri: "file:///group/w1.txt", name: "w1.txt", mimeType: "text/plain" }];
  const share = { text: "", files, arrivedAt: Date.now(), generation: 1 };
  vi.mocked(takeIncomingShare).mockReturnValueOnce(share);
  let settle!: () => void;
  vi.mocked(readSharedFiles).mockReturnValueOnce(
    new Promise((resolve) => {
      settle = () =>
        resolve({
          attachments: [
            { id: "w1", name: "w1.txt", mimeType: "text/plain", contentBase64: "aGk=" },
          ],
          skipped: [],
          failedFiles: [],
          sources: [files[0]!.uri],
        });
    }),
  );
  /** Settles the read in the warm link's layout phase, after its commit and before its effects. */
  function SettleOnCommit({ botId }: { botId: string }) {
    useLayoutEffect(() => {
      if (botId === "bot-warm-b") settle();
    }, [botId]);
    return null;
  }
  vi.mocked(retryIncomingShare).mockClear();
  vi.mocked(releaseIncomingShareFiles).mockClear();
  mount(<ImportProbe botId="bot-warm-a" />);

  // Outside act, so React schedules the passive effects as it does on a device.
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);
  root.render(
    <>
      <ImportProbe botId="bot-warm-b" />
      <SettleOnCommit botId="bot-warm-b" />
    </>,
  );
  // Wait for the requeue itself: the passive effects run on the scheduler's clock, not a fixed delay.
  await vi.waitFor(() => expect(retryIncomingShare).toHaveBeenCalledWith(share));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

  // The share goes back to the queue, as when the read settles after the switch; it is not dropped.
  expect(retryIncomingShare).toHaveBeenCalledWith(share);
  expect(releaseIncomingShareFiles).not.toHaveBeenCalledWith(
    expect.arrayContaining([expect.objectContaining({ uri: files[0]!.uri })]),
  );
});

it("keeps a share for the committed chat when a render of another chat is discarded", async () => {
  const files = [{ uri: "file:///group/t1.txt", name: "t1.txt", mimeType: "text/plain" }];
  const share = { text: "", files, arrivedAt: Date.now(), generation: 1 };
  vi.mocked(takeIncomingShare).mockReturnValueOnce(share);
  let settle!: () => void;
  vi.mocked(readSharedFiles).mockReturnValueOnce(
    new Promise((resolve) => {
      settle = () =>
        resolve({
          attachments: [
            { id: "t1", name: "t1.txt", mimeType: "text/plain", contentBase64: "aGk=" },
          ],
          skipped: [],
          failedFiles: [],
          sources: [files[0]!.uri],
        });
    }),
  );
  const never = new Promise<never>(() => {});
  function Suspends(): null {
    use(never);
    return null;
  }
  vi.mocked(retryIncomingShare).mockClear();
  mount(
    <Suspense fallback={null}>
      <ImportProbe botId="bot-kept-a" />
    </Suspense>,
  );

  // A transition renders chat B, which suspends, so chat A stays on screen.
  await act(async () =>
    startTransition(() =>
      root.render(
        <Suspense fallback={null}>
          <ImportProbe botId="bot-kept-b" />
          <Suspends />
        </Suspense>,
      ),
    ),
  );
  await act(async () => settle());
  // The suspended render of chat B is discarded: chat A renders again.
  await act(async () =>
    root.render(
      <Suspense fallback={null}>
        <ImportProbe botId="bot-kept-a" />
      </Suspense>,
    ),
  );

  expect(retryIncomingShare).not.toHaveBeenCalledWith(share);
  const kept = committedAttachments.activePendingAttachments;
  expect(kept.map((item) => item.id)).toEqual(["t1"]);
});
