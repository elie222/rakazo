import { resolveComposerSendPlan } from "@rakazo/core";
import { beforeEach, expect, it, vi } from "vitest";
import { hasSavedUnsentSends, OUTBOX_MAX_BYTES, outboxDisk } from "./outbox-disk";
import { disk, files } from "./outbox-disk.test-support";
import type { SendAttempt } from "./thread-feedback";
import { OUTBOX_MAX_ENTRIES } from "./thread-feedback";

vi.mock("expo-file-system", () => import("./outbox-disk.test-support"));

const scope = {
  apiBase: "https://api.example.test",
  userId: "user-a",
  cacheSession: "namespace-a",
  spaceId: "space-a",
};
function attempt(nonce = "nonce-a"): SendAttempt {
  return {
    ...scope,
    state: "pending",
    session: 1,
    clientNonce: nonce,
    artifactIds: new Map([["attachment-a", "artifact-a"]]),
    payload: {
      originThreadKey: "bot-a",
      displayText: "Hello",
      replyPreview: null,
      botTarget: "bot-a",
      reroutedToGroup: false,
      plan: resolveComposerSendPlan({ text: "Hello", mentions: [], hasAttachments: true }),
      replyQuote: null,
      attachments: [
        {
          id: "attachment-a",
          name: "photo.png",
          mimeType: "image/png",
          contentBase64: "aGVsbG8=",
          previewUri: "file:///fake-preview",
        },
      ],
    },
  };
}
beforeEach(() => {
  files.clear();
  disk.full = false;
  disk.failAt = [];
});
it("restores payload, uploaded ids and nonce for an idempotent retry", async () => {
  const original = attempt();
  expect(outboxDisk.admit(original)).toBe(true);
  outboxDisk.save([original]);
  files.set("document/outbox/delivered/0", "orphan");
  const [restored] = outboxDisk.load(2, scope);
  expect(restored).toMatchObject({
    state: "queued",
    session: 2,
    clientNonce: original.clientNonce,
  });
  expect(files.has("document/outbox/delivered/0")).toBe(false);
  expect(restored?.artifactIds).toEqual(original.artifactIds);
  expect(restored?.payload.attachments[0]?.contentBase64).toBe("");
  restored!.artifactIds.clear();
  await outboxDisk.hydrate(restored!);
  expect(restored?.payload.attachments[0]?.contentBase64).toBe("aGVsbG8=");
  const metadata = files.get("document/outbox/sends-v4.json");
  expect(metadata).not.toContain("aGVsbG8=");
  expect(metadata).not.toContain("file:");
});
it.each([
  { userId: "user-b" },
  { apiBase: "https://other.example.test" },
  { cacheSession: "namespace-b" },
])("rejects a different owner or session %j", (change) => {
  outboxDisk.save([attempt()]);
  expect(outboxDisk.load(2, { ...scope, ...change })).toEqual([]);
});
it("caps the persisted count and wipes every entry", () => {
  outboxDisk.save(Array.from({ length: OUTBOX_MAX_ENTRIES + 5 }, (_, i) => attempt(`nonce-${i}`)));
  expect(outboxDisk.load(2, scope)).toHaveLength(OUTBOX_MAX_ENTRIES);
  outboxDisk.clear();
  expect(files.size).toBe(0);
});
it("reports a saved queue whoever owns it, and none once cleared", () => {
  expect(hasSavedUnsentSends()).toBe(false);
  outboxDisk.save([]);
  expect(hasSavedUnsentSends()).toBe(false);
  outboxDisk.save([attempt()]);
  expect(hasSavedUnsentSends()).toBe(true);
  outboxDisk.clear();
  expect(hasSavedUnsentSends()).toBe(false);
});
it("treats corrupt storage as an empty outbox", () => {
  files.set("document/outbox/sends-v4.json", "{");
  expect(outboxDisk.load(2, scope)).toEqual([]);
});

it("rejects a full attachment budget without rewriting existing bytes", () => {
  files.set("document/outbox/old/0", "x");
  const large = attempt();
  large.payload.attachments[0]!.contentBase64 = "x".repeat(Math.ceil((OUTBOX_MAX_BYTES * 4) / 3));
  expect(outboxDisk.admit(large)).toBe(false);
  expect(files.get("document/outbox/old/0")).toBe("x");
});

it("leaves a send larger than the whole outbox to memory", () => {
  const large = attempt();
  const contentBase64 = "x".repeat(Math.ceil((OUTBOX_MAX_BYTES * 4) / 3) + 4);
  large.payload.attachments[0]!.contentBase64 = contentBase64;
  expect(() => outboxDisk.admit(large)).toThrow("OUTBOX_STORAGE_UNAVAILABLE");
  expect(large.payload.attachments[0]!.contentBase64).toBe(contentBase64);
});

it("does not reuse leftover bytes for a repeated nonce in another session", () => {
  files.set("document/outbox/nonce-a/0", "old-private-placeholder");
  const next = { ...attempt(), userId: "user-b", cacheSession: "namespace-b" };
  expect(outboxDisk.admit(next)).toBe(false);
  expect(next.payload.attachments[0]?.contentBase64).toBe("aGVsbG8=");
});

function saved(...nonces: string[]) {
  const attempts = nonces.map((nonce) => attempt(nonce));
  for (const a of attempts) outboxDisk.admit(a);
  outboxDisk.save(attempts);
  return attempts;
}
function stored() {
  return [...files.keys()].sort();
}

it("keeps the earlier queue when a later index write fails", () => {
  const [first] = saved("nonce-a");
  disk.full = true;
  expect(() => outboxDisk.save([first!, attempt("nonce-b")])).toThrow();
  disk.full = false;
  expect(outboxDisk.load(2, scope).map((a) => a.clientNonce)).toEqual(["nonce-a"]);
  expect(files.has("document/outbox/nonce-a/0")).toBe(true);
});

it.each([
  "create:sends-v4.json.tmp",
  "write:sends-v4.json.tmp",
  "move:sends-v4.json.bak",
  "move:sends-v4.json",
])("restores the last committed queue, not the failed one, when a save stops at %s", (step) => {
  const [first] = saved("nonce-a");
  const committed = files.get("document/outbox/sends-v4.json");
  const rejected = attempt("nonce-b");
  outboxDisk.admit(rejected);
  disk.failAt = [step];
  expect(() => outboxDisk.save([first!, rejected])).toThrow();
  outboxDisk.forget(rejected);
  expect(outboxDisk.load(2, scope).map((a) => a.clientNonce)).toEqual(["nonce-a"]);
  expect(files.get("document/outbox/sends-v4.json")).toBe(committed);
  expect(stored()).toEqual(["document/outbox/nonce-a/0", "document/outbox/sends-v4.json"]);
});

it("keeps the restored queue when the first save after an interrupted swap fails", () => {
  const [first] = saved("nonce-a");
  disk.failAt = ["move:sends-v4.json"];
  expect(() => outboxDisk.save([first!, attempt("nonce-b")])).toThrow();
  const restored = outboxDisk.load(2, scope);
  disk.full = true;
  expect(() => outboxDisk.save(restored)).toThrow();
  disk.full = false;
  expect(outboxDisk.load(3, scope).map((a) => a.clientNonce)).toEqual(["nonce-a"]);
  expect(files.has("document/outbox/nonce-a/0")).toBe(true);
});

it("counts a save as committed when the new index is in place but its replacement stays", async () => {
  const [first] = saved("nonce-a");
  const second = attempt("nonce-b");
  outboxDisk.admit(second);
  disk.failAt = ["keep-source:sends-v4.json.tmp"];
  // Like sendAttempt(), delete the files of a message whose save failed.
  try {
    outboxDisk.save([first!, second]);
  } catch {
    outboxDisk.forget(second);
  }
  expect(files.has("document/outbox/sends-v4.json.tmp")).toBe(false);
  const restored = outboxDisk.load(2, scope);
  expect(restored.map((a) => a.clientNonce)).toEqual(["nonce-a", "nonce-b"]);
  for (const a of restored) {
    a.artifactIds.clear();
    await outboxDisk.hydrate(a);
  }
  expect(stored()).toEqual([
    "document/outbox/nonce-a/0",
    "document/outbox/nonce-b/0",
    "document/outbox/sends-v4.json",
  ]);
});

it("does not set a partial index aside over the last committed one", () => {
  const [first] = saved("nonce-a");
  disk.failAt = ["partial:sends-v4.json"];
  expect(() => outboxDisk.save([first!, attempt("nonce-b")])).toThrow();
  disk.failAt = ["move:sends-v4.json"];
  expect(() => outboxDisk.save([first!, attempt("nonce-c")])).toThrow();
  expect(outboxDisk.load(2, scope).map((a) => a.clientNonce)).toEqual(["nonce-a"]);
  expect(files.has("document/outbox/nonce-a/0")).toBe(true);
});

it("keeps saving after earlier saves, and keeps the last one when a later save fails", () => {
  const [first, second] = saved("nonce-a", "nonce-b");
  outboxDisk.save([first!]);
  outboxDisk.save([first!, second!]);
  disk.full = true;
  expect(() => outboxDisk.save([second!])).toThrow();
  disk.full = false;
  expect(outboxDisk.load(2, scope).map((a) => a.clientNonce)).toEqual(["nonce-a", "nonce-b"]);
});

it("counts a save as committed when its backup cannot be deleted", () => {
  const [, second] = saved("nonce-a", "nonce-b");
  disk.failAt = ["delete:sends-v4.json.bak"];
  outboxDisk.save([second!]);
  expect(outboxDisk.load(2, scope).map((a) => a.clientNonce)).toEqual(["nonce-b"]);
  expect(stored()).toEqual(["document/outbox/nonce-b/0", "document/outbox/sends-v4.json"]);
});

it.each(["sends-v4.json.tmp", "sends-v4.json.bak"])(
  "keeps a full queue when an interrupted save left %s next to it",
  (leftover) => {
    saved("nonce-a");
    const index = files.get("document/outbox/sends-v4.json")!;
    files.set("document/outbox/nonce-a/0", "x".repeat(OUTBOX_MAX_BYTES - Buffer.byteLength(index)));
    files.set(`document/outbox/${leftover}`, index);
    expect(outboxDisk.load(2, scope).map((a) => a.clientNonce)).toEqual(["nonce-a"]);
    expect(stored()).toEqual(["document/outbox/nonce-a/0", "document/outbox/sends-v4.json"]);
  },
);

it("keeps the queue on disk when reading it fails, so a later load retries", () => {
  saved("nonce-a");
  const before = stored();
  disk.failAt = ["read:sends-v4.json"];
  expect(() => outboxDisk.load(2, scope)).toThrow();
  expect(stored()).toEqual(before);
  expect(outboxDisk.load(2, scope).map((a) => a.clientNonce)).toEqual(["nonce-a"]);
});

it("keeps the queue in documents, which the OS does not evict like the cache", () => {
  saved("nonce-a");
  expect(stored()).toEqual(["document/outbox/nonce-a/0", "document/outbox/sends-v4.json"]);
});

/** An outbox an earlier build left in the cache. */
function legacy(...nonces: string[]) {
  saved(...nonces);
  for (const [path, text] of [...files]) {
    files.delete(path);
    files.set(path.replace(/^document\//, "cache/"), text);
  }
}
function loaded() {
  return outboxDisk.load(2, scope).map((a) => a.clientNonce);
}

it("reports a queue still in the earlier cache outbox until its move is marked complete", () => {
  legacy("nonce-a");
  // Before the first load moves it, for example when the session expired across the upgrade.
  expect(hasSavedUnsentSends()).toBe(true);
  files.set("document/outbox-legacy-done", "");
  expect(hasSavedUnsentSends()).toBe(false);
});
it("reports the earlier cache outbox's backup index too", () => {
  legacy("nonce-a");
  files.set("cache/outbox/sends-v4.json.bak", files.get("cache/outbox/sends-v4.json")!);
  files.delete("cache/outbox/sends-v4.json");
  expect(hasSavedUnsentSends()).toBe(true);
  // A readable index wins over a stale backup, as on load.
  files.set("cache/outbox/sends-v4.json", "[]");
  expect(hasSavedUnsentSends()).toBe(false);
});
it("moves an earlier cache outbox to documents", async () => {
  legacy("nonce-a");
  const [restored] = outboxDisk.load(2, scope);
  expect(restored?.clientNonce).toBe("nonce-a");
  restored!.artifactIds.clear();
  await outboxDisk.hydrate(restored!);
  expect(restored?.payload.attachments[0]?.contentBase64).toBe("aGVsbG8=");
  expect(stored()).toEqual(["document/outbox/nonce-a/0", "document/outbox/sends-v4.json"]);
});

it("moves the cache outbox only once, even while its old copy cannot be deleted", () => {
  legacy("nonce-a", "nonce-b");
  disk.failAt = ["delete:cache/outbox"];
  const [, second] = outboxDisk.load(2, scope);
  outboxDisk.save([second!]);
  expect(loaded()).toEqual(["nonce-b"]);
  expect(stored()).toEqual(["document/outbox/nonce-b/0", "document/outbox/sends-v4.json"]);
});

it("copies again from the intact cache outbox when a copy stops partway", () => {
  legacy("nonce-a", "nonce-b");
  disk.failAt = ["partial:document/outbox"];
  expect(() => outboxDisk.load(2, scope)).toThrow();
  expect(files.has("cache/outbox/sends-v4.json")).toBe(true);
  expect(loaded()).toEqual(["nonce-a", "nonce-b"]);
  expect(stored()).toEqual([
    "document/outbox/nonce-a/0",
    "document/outbox/nonce-b/0",
    "document/outbox/sends-v4.json",
  ]);
});

it("keeps the cache outbox and blocks the restore when the copy cannot be marked complete", () => {
  legacy("nonce-a", "nonce-b");
  disk.failAt = ["silent-create:outbox-legacy-done", "partial-delete:cache/outbox"];
  expect(() => outboxDisk.load(2, scope)).toThrow();
  const [first, second] = outboxDisk.load(2, scope);
  const third = attempt("nonce-c");
  outboxDisk.admit(third);
  outboxDisk.save([first!, second!, third]);
  expect(loaded()).toEqual(["nonce-a", "nonce-b", "nonce-c"]);
  expect(files.has("document/outbox/nonce-c/0")).toBe(true);
});

it("copies again when the copy silently skipped an attachment folder", async () => {
  legacy("nonce-a", "nonce-b");
  disk.failAt = ["skip:cache/outbox/nonce-b"];
  expect(() => outboxDisk.load(2, scope)).toThrow();
  expect(files.has("cache/outbox/nonce-b/0")).toBe(true);
  const restored = outboxDisk.load(2, scope);
  expect(restored.map((a) => a.clientNonce)).toEqual(["nonce-a", "nonce-b"]);
  for (const a of restored) {
    a.artifactIds.clear();
    await outboxDisk.hydrate(a);
  }
  expect(files.has("cache/outbox/sends-v4.json")).toBe(false);
});

it("reports a clear that can neither mark nor delete the cache outbox", () => {
  legacy("nonce-a");
  disk.failAt = ["silent-create:outbox-legacy-done", "delete:cache/outbox"];
  expect(() => outboxDisk.clear()).toThrow();
});

it.each([
  ["after", true],
  ["before", false],
])("does not bring back cleared messages %s the cache outbox was moved", (_, moved) => {
  legacy("nonce-a");
  disk.failAt = ["delete:cache/outbox"];
  if (moved) outboxDisk.load(2, scope);
  disk.failAt = ["delete:cache/outbox"];
  outboxDisk.clear();
  expect(files.has("cache/outbox/sends-v4.json")).toBe(true);
  expect(loaded()).toEqual([]);
  expect(stored()).toEqual([]);
});

it("keeps committed sends when an interrupted swap leaves room for an orphan", async () => {
  const committed = saved("first", "second");
  const index = files.get("document/outbox/sends-v4.json")!;
  files.set(
    "document/outbox/first/0",
    "x".repeat(OUTBOX_MAX_BYTES - Buffer.byteLength(index) - 32),
  );
  disk.failAt = ["move:sends-v4.json"];
  expect(() => outboxDisk.save(committed)).toThrow();
  const orphan = attempt("third");
  orphan.payload.attachments[0]!.contentBase64 = "YWJj".repeat(32);
  expect(outboxDisk.admit(orphan)).toBe(true);
  disk.failAt = ["write:sends-v4.json.tmp"];
  expect(() => outboxDisk.save([...committed, orphan])).toThrow();

  const restored = outboxDisk.load(2, scope);
  expect(restored.map((a) => a.clientNonce)).toEqual(["first", "second"]);
  expect(files.has("document/outbox/third/0")).toBe(false);
  restored[1]!.artifactIds.clear();
  await outboxDisk.hydrate(restored[1]!);
  expect(restored[1]!.payload.attachments[0]!.contentBase64).toBe("aGVsbG8=");
});
