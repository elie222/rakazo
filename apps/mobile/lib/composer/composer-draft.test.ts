import { beforeEach, expect, it, vi } from "vitest";
import { failing, files } from "./composer-disk.test-support";
import type { ComposerDraftScope } from "./composer-draft";
import { composerDraftScope, readComposerDraft, writeComposerDraft } from "./composer-draft";

vi.mock("../api/api", () => ({ currentApiBase: () => "https://api.example.test" }));

const scope: ComposerDraftScope = {
  apiBase: "https://api.example.test",
  userId: "user-a",
  threadKey: "bot:bot-1",
};
function draftPath(root: string) {
  return `${root}/composer-drafts-v1/${encodeURIComponent(scope.apiBase)}/user-${encodeURIComponent(scope.userId)}/${encodeURIComponent(scope.threadKey)}.json`;
}
function legacyDraft(body: string) {
  files.set(draftPath("cache"), JSON.stringify({ version: 1, text: body, bindings: [] }));
}

beforeEach(() => {
  files.clear();
  failing.copy = false;
  failing.create = false;
  failing.skip = "";
});

it("keeps a bot's private and shared chats in separate drafts", () => {
  const privateChat = composerDraftScope("user-a", "bot-1", undefined, "private-1")!;
  const sharedChat = composerDraftScope("user-a", "bot-1", undefined, "shared-1")!;
  expect(writeComposerDraft(privateChat, "For me only", [])).toBe(true);
  expect(readComposerDraft(sharedChat).text).toBe("");
  expect(readComposerDraft(privateChat).text).toBe("For me only");
});

it("does not restore a sent draft after a failed move to a thread", () => {
  const thread = composerDraftScope("user-a", "bot-1", undefined, "thread")!;
  expect(writeComposerDraft(scope, "Send once", [])).toBe(true);
  failing.create = true;
  expect(readComposerDraft(thread).text).toBe("Send once");
  failing.create = false;
  expect(readComposerDraft(thread).text).toBe("Send once");
  expect(writeComposerDraft(thread, "", [])).toBe(true);
  expect(readComposerDraft(thread).text).toBe("");
});

it("keeps drafts in documents, not the cache", () => {
  expect(writeComposerDraft(scope, "Draft text", [])).toBe(true);
  expect(files.has(draftPath("document"))).toBe(true);
  expect(files.has(draftPath("cache"))).toBe(false);
  expect(readComposerDraft(scope)).toEqual({ text: "Draft text", bindings: [] });
});

it("moves a draft left in the cache into documents before reading it", () => {
  legacyDraft("Legacy draft");
  expect(readComposerDraft(scope).text).toBe("Legacy draft");
  expect(files.has(draftPath("document"))).toBe(true);
  expect(files.has(draftPath("cache"))).toBe(false);
});

it("does not copy a migrated cache draft over a newer saved one", () => {
  legacyDraft("Legacy draft");
  expect(readComposerDraft(scope).text).toBe("Legacy draft");
  expect(writeComposerDraft(scope, "Newer draft", [])).toBe(true);
  legacyDraft("Legacy draft");
  expect(readComposerDraft(scope).text).toBe("Newer draft");
});

it("does not let a cache draft reappear over drafts from a clean first launch", () => {
  expect(writeComposerDraft(scope, "First draft", [])).toBe(true);
  // A downgrade wrote to the cache again; its copy must not replace the newer draft.
  legacyDraft("Downgrade draft");
  expect(readComposerDraft(scope).text).toBe("First draft");
  expect(files.has(draftPath("document"))).toBe(true);
});

it("reads the draft from the cache while the copy to documents fails", () => {
  legacyDraft("Unsent draft");
  failing.copy = true;
  expect(readComposerDraft(scope).text).toBe("Unsent draft");
  failing.copy = false;
  // The composer's automatic save of what it read cannot erase the draft.
  expect(writeComposerDraft(scope, "Unsent draft", [])).toBe(true);
  expect(readComposerDraft(scope).text).toBe("Unsent draft");
});
it("keeps failed writes in memory until the next successful save", () => {
  failing.create = true;
  expect(writeComposerDraft(scope, "First draft", [])).toBe(false);
  expect(files.has(draftPath("document"))).toBe(false);
  expect(readComposerDraft(scope).text).toBe("First draft");
  expect(writeComposerDraft(scope, "Edited draft", [])).toBe(false);
  expect(readComposerDraft(scope).text).toBe("Edited draft");
  failing.create = false;
  expect(writeComposerDraft(scope, "Recovered", [])).toBe(true);
  expect(readComposerDraft(scope).text).toBe("Recovered");
});

it("copies again when the copy silently skipped a folder of drafts", () => {
  legacyDraft("First account draft");
  const other: ComposerDraftScope = { ...scope, userId: "user-b" };
  const otherPath = draftPath("cache").replace("user-user-a", "user-user-b");
  files.set(otherPath, JSON.stringify({ version: 1, text: "Second account draft", bindings: [] }));
  failing.skip = otherPath.slice(0, otherPath.lastIndexOf("/"));
  expect(readComposerDraft(other).text).toBe("Second account draft");
  expect(files.has(otherPath)).toBe(true);
  expect(files.has("document/composer-drafts-legacy-done")).toBe(false);
  failing.skip = "";
  expect(readComposerDraft(other).text).toBe("Second account draft");
  expect(readComposerDraft(scope).text).toBe("First account draft");
  expect(files.has(otherPath)).toBe(false);
  expect(files.has("document/composer-drafts-legacy-done")).toBe(true);
});

it("saves and clears drafts in the cache while every copy skips a folder", () => {
  legacyDraft("First account draft");
  const other: ComposerDraftScope = { ...scope, userId: "user-b" };
  const otherGroup: ComposerDraftScope = { ...other, threadKey: "group:group-1" };
  const otherPath = draftPath("cache").replace("user-user-a", "user-user-b");
  const groupPath = otherPath.replace("bot%3Abot-1", "group%3Agroup-1");
  files.set(otherPath, JSON.stringify({ version: 1, text: "Second account draft", bindings: [] }));
  files.set(groupPath, JSON.stringify({ version: 1, text: "Group draft", bindings: [] }));
  failing.skip = otherPath.slice(0, otherPath.lastIndexOf("/"));
  expect(writeComposerDraft(scope, "Edited draft", [])).toBe(true);
  expect(writeComposerDraft(other, "", [])).toBe(true);
  expect(writeComposerDraft(otherGroup, "Edited group draft", [])).toBe(true);
  // Every read starts from disk, as after a restart.
  expect(readComposerDraft(scope).text).toBe("Edited draft");
  expect(readComposerDraft(other).text).toBe("");
  expect(readComposerDraft(otherGroup).text).toBe("Edited group draft");
  expect(writeComposerDraft(scope, "", [])).toBe(true);
  expect(readComposerDraft(scope).text).toBe("");
  expect(files.has("document/composer-drafts-legacy-done")).toBe(false);
  failing.skip = "";
  expect(readComposerDraft(otherGroup).text).toBe("Edited group draft");
  expect(readComposerDraft(other).text).toBe("");
  expect(readComposerDraft(scope).text).toBe("");
  expect(files.has(groupPath.replace("cache/", "document/"))).toBe(true);
  expect(files.has(groupPath)).toBe(false);
  expect(files.has("document/composer-drafts-legacy-done")).toBe(true);
});

it("migrates a legacy bot:<id> draft once into the first thread-qualified scope", () => {
  const legacyScope: ComposerDraftScope = { ...scope, threadKey: "bot:bot-1" };
  const sharedScope: ComposerDraftScope = { ...scope, threadKey: "bot:bot-1:thread-shared" };
  const privateScope: ComposerDraftScope = { ...scope, threadKey: "bot:bot-1:thread-private" };
  expect(writeComposerDraft(legacyScope, "Carry this over", [])).toBe(true);

  expect(readComposerDraft(sharedScope).text).toBe("Carry this over");
  expect(readComposerDraft(legacyScope).text).toBe("");
  expect(readComposerDraft(privateScope).text).toBe("");
});

it("retries legacy cleanup when clearing a migrated draft after a delete failure", () => {
  const thread = { ...scope, threadKey: "bot:bot-1:retry" };
  expect(writeComposerDraft(scope, "Send once", [])).toBe(true);
  failing.remove = draftPath("document");
  try {
    expect(readComposerDraft(thread).text).toBe("Send once");
  } finally {
    failing.remove = "";
  }
  expect(writeComposerDraft(thread, "", [])).toBe(true);
  expect(readComposerDraft(thread).text).toBe("");
});
