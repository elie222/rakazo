import { chatThreadKey, shownBotThreadId } from "@rakazo/core";
import { describe, expect, it, vi } from "vitest";

import {
  appendComposerDraftText,
  askDraftKey,
  beginComposerDraftSubmission,
  beginDraftDictation,
  clearComposerDrafts,
  composerDraftBindingsKey,
  composerDraftStorageKey,
  composerHoldsUnsavedWork,
  forgetAskDrafts,
  forgetUnsavedDrafts,
  forwardComposerOffers,
  hasUnsentComposerDraft,
  keepComposerRetryNonce,
  offerComposerText,
  readComposerDraft,
  readComposerDraftBindings,
  readComposerRetryNonce,
  replaceComposerDraft,
  settleComposerDraftSubmission,
  subscribeComposerOffer,
  syncDraftDeletions,
  writeComposerDraft,
  writeComposerRetryNonce,
} from "./composer-draft.js";

function memoryStorage(initial: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
  };
}

describe("composer drafts", () => {
  it("scopes stored drafts per thread", () => {
    expect(composerDraftStorageKey("bot:1")).toBe("rakazo.composerDraft.bot:1");
    expect(composerDraftStorageKey("group:2")).toBe("rakazo.composerDraft.group:2");
  });

  it("keeps a bot's private and shared chats in separate drafts", () => {
    const storage = memoryStorage();
    const key = (snapshot: { botId: string; threadId: string } | null) =>
      chatThreadKey("bot:bot-1", shownBotThreadId("bot-1", snapshot, "shared-1"));
    writeComposerDraft(key({ botId: "bot-1", threadId: "private-1" }), "secret", storage);
    expect(readComposerDraft(key({ botId: "bot-1", threadId: "shared-1" }), storage)).toBe("");
    expect(readComposerDraft(key(null), storage)).toBe("");
    expect(readComposerDraft(key({ botId: "bot-2", threadId: "private-1" }), storage)).toBe("");
    expect(readComposerDraft(key({ botId: "bot-1", threadId: "private-1" }), storage)).toBe(
      "secret",
    );
  });

  it("hands what a card offers the chat to the composer of the thread on screen", () => {
    const received = vi.fn();
    const stopListening = subscribeComposerOffer("bot:bot-1:private-1", received);
    const stopForwarding = forwardComposerOffers("bot:bot-1", "bot:bot-1:private-1");
    offerComposerText("bot:bot-1", "make a chart");
    stopForwarding();
    offerComposerText("bot:bot-1", "late");
    stopListening();
    expect(received.mock.calls).toEqual([["make a chart"]]);
  });

  it("round-trips a draft and clears the key when empty", () => {
    const storage = memoryStorage();
    expect(readComposerDraft("bot:1", storage)).toBe("");
    writeComposerDraft("bot:1", "hello @ada", storage);
    expect(readComposerDraft("bot:1", storage)).toBe("hello @ada");
    expect(readComposerDraft("group:2", storage)).toBe("");
    writeComposerDraft("bot:1", "", storage);
    expect(readComposerDraft("bot:1", storage)).toBe("");
  });

  it("tolerates missing storage", () => {
    expect(readComposerDraft("bot:1", null)).toBe("");
    writeComposerDraft("bot:1", "hi", null);
    expect(readComposerDraft("bot:1", null)).toBe("hi");
    writeComposerDraft("bot:1", "", null);
  });
  it("reports a replacement kept only in memory when storage is unavailable", () => {
    vi.stubGlobal("localStorage", undefined);
    try {
      expect(replaceComposerDraft("designer", "Make a set", [])).toBe(false);
      expect(readComposerDraft("designer")).toBe("Make a set");
    } finally {
      writeComposerDraft("designer", "");
      vi.unstubAllGlobals();
    }
  });

  it("retires the sent draft when typing the next message during a send exceeds quota", () => {
    const storage = memoryStorage();
    vi.stubGlobal("localStorage", storage);
    try {
      const first = beginComposerDraftSubmission("thread", "one");
      storage.setItem = () => {
        throw new Error("full");
      };
      writeComposerDraft("thread", "two", storage, [], { text: "", bindings: [] });
      settleComposerDraftSubmission("thread", first, true);
      expect(readComposerDraft("thread")).toBe("two");
      const second = beginComposerDraftSubmission("thread", "two");
      settleComposerDraftSubmission("thread", second, true);
      expect(readComposerDraft("thread")).toBe("");
    } finally {
      clearComposerDrafts();
      vi.unstubAllGlobals();
    }
  });

  it("keeps mention identities across a failed save, rejected send and reopen", () => {
    const storage = memoryStorage();
    vi.stubGlobal("localStorage", storage);
    const set = storage.setItem;
    storage.setItem = (key, value) => {
      if (key === composerDraftBindingsKey("thread")) throw new Error("full");
      set(key, value);
    };
    const bindings = [
      { start: 0, end: 4, mention: { kind: "bot" as const, id: "1", name: "Bob" } },
    ];
    try {
      writeComposerDraft("thread", "@Bob", storage, bindings);
      const sent = beginComposerDraftSubmission("thread", "@Bob");
      settleComposerDraftSubmission("thread", sent, false);
      expect(composerHoldsUnsavedWork()).toBe(true);
      expect(readComposerDraftBindings("thread")).toEqual(bindings);
      storage.setItem = set;
      writeComposerDraft("thread", "@Bob", storage);
      expect(composerHoldsUnsavedWork()).toBe(false);
      expect(readComposerDraftBindings("thread")).toEqual(bindings);
    } finally {
      writeComposerDraft("thread", "", storage);
      vi.unstubAllGlobals();
    }
  });

  it("keeps only late dictation in memory when the combined draft cannot be saved", () => {
    const storage = memoryStorage();
    vi.stubGlobal("localStorage", storage);
    try {
      const sent = beginComposerDraftSubmission("dictated", "sent");
      storage.setItem = () => {
        throw new Error("full");
      };
      appendComposerDraftText("dictated", "more");
      settleComposerDraftSubmission("dictated", sent, true);
      expect(readComposerDraft("dictated")).toBe("more");
      expect(storage.getItem(composerDraftStorageKey("dictated"))).toBeNull();
    } finally {
      writeComposerDraft("dictated", "", storage);
      vi.unstubAllGlobals();
    }
  });

  it("preserves saved mentions on a failed rewrite and ignores an older retry key after editing", () => {
    const storage = memoryStorage();
    const bindings = [
      { start: 0, end: 4, mention: { kind: "bot" as const, id: "1", name: "Bob" } },
    ];
    writeComposerDraft("rewrite", "@Bob", storage, bindings);
    writeComposerRetryNonce("rewrite", "older", storage);
    const denied = () => {
      throw new Error("denied");
    };
    const blocked = { ...storage, setItem: denied, removeItem: denied };
    try {
      writeComposerDraft("rewrite", "@Bob", blocked);
      expect(readComposerDraftBindings("rewrite", blocked)).toEqual(bindings);
      writeComposerDraft("rewrite", "new", blocked);
      expect(readComposerRetryNonce("rewrite", blocked)).toBeNull();
    } finally {
      writeComposerDraft("rewrite", "", storage);
    }
  });

  it("keeps a retry key only for the same memory draft, including its mentions", () => {
    const storage = memoryStorage();
    storage.setItem = () => {
      throw new Error("full");
    };
    vi.stubGlobal("localStorage", storage);
    try {
      const sent = beginComposerDraftSubmission("retry", "@Bob");
      settleComposerDraftSubmission("retry", sent, false);
      keepComposerRetryNonce("retry", sent, "first");
      expect(readComposerRetryNonce("retry")).toBe("first");
      writeComposerDraft("retry", "@Bob", storage, [
        { start: 0, end: 4, mention: { kind: "bot", id: "1", name: "Bob" } },
      ]);
      keepComposerRetryNonce("retry", sent, "first");
      expect(readComposerRetryNonce("retry")).toBeNull();
    } finally {
      writeComposerDraft("retry", "", storage);
      vi.unstubAllGlobals();
    }
  });

  it.each([false, true])(
    "retires the saved draft after a quota failure unless another tab rebound it (rebound: %s)",
    (rebound) => {
      const storage = memoryStorage();
      vi.stubGlobal("localStorage", storage);
      const bindings = [
        {
          start: 0,
          end: 4,
          mention: { kind: "bot" as const, id: "first", name: "Bob", pickerMetadata: true },
        },
      ];
      const set = storage.setItem;
      try {
        writeComposerDraft("quota", "@Bob", storage, bindings);
        storage.setItem = () => {
          throw new Error("full");
        };
        const reopened = readComposerDraftBindings("quota", storage);
        writeComposerDraft("quota", "@Bob hello", storage, reopened, {
          text: "@Bob",
          bindings: reopened,
        });
        const sent = beginComposerDraftSubmission("quota", "@Bob hello");
        if (rebound) {
          const other = JSON.stringify({
            version: 1,
            text: "@Bob",
            bindings: [{ ...bindings[0], mention: { kind: "bot", id: "second", name: "Bob" } }],
          });
          set(composerDraftBindingsKey("quota"), other);
          storage.setItem = set;
          appendComposerDraftText("quota", "later");
          expect(storage.getItem(composerDraftBindingsKey("quota"))).toBe(other);
        }
        settleComposerDraftSubmission("quota", sent, true);
        expect(readComposerDraft("quota")).toBe(rebound ? "later" : "");
        expect(storage.getItem(composerDraftStorageKey("quota"))).toBe(rebound ? "@Bob" : null);
        if (rebound) expect(storage.getItem(composerDraftBindingsKey("quota"))).toContain("second");
      } finally {
        writeComposerDraft("quota", "", storage);
        vi.unstubAllGlobals();
      }
    },
  );

  it("does not replay the original send after dictation changes an unsaved draft", () => {
    writeComposerDraft("voice", "first", null);
    const sent = beginComposerDraftSubmission("voice", "first");
    appendComposerDraftText("voice", "second");
    settleComposerDraftSubmission("voice", sent, false);
    keepComposerRetryNonce("voice", sent, "original");
    try {
      expect(readComposerDraft("voice")).toBe("first second");
      expect(readComposerRetryNonce("voice")).toBeNull();
    } finally {
      writeComposerDraft("voice", "", null);
    }
  });

  it("retires accepted text when removing the previous mention record failed", () => {
    const storage = memoryStorage();
    vi.stubGlobal("localStorage", storage);
    try {
      writeComposerDraft("partial", "@Bob", storage, [
        { start: 0, end: 4, mention: { kind: "bot", name: "Bob", id: "1" } },
      ]);
      const remove = storage.removeItem;
      storage.removeItem = (key) => {
        if (key === composerDraftBindingsKey("partial")) throw new Error("denied");
        remove(key);
      };
      writeComposerDraft("partial", "hello", storage, []);
      const sent = beginComposerDraftSubmission("partial", "hello");
      settleComposerDraftSubmission("partial", sent, true);
      expect(storage.getItem(composerDraftStorageKey("partial"))).toBeNull();
      expect(composerHoldsUnsavedWork()).toBe(false);
    } finally {
      writeComposerDraft("partial", "", null);
      vi.unstubAllGlobals();
    }
  });

  it("drops only the deleted chat's draft and recording across tabs", async () => {
    const discard = vi.fn();
    const close = syncDraftDeletions(discard);
    const other = new BroadcastChannel("rakazo.deleted-chat");
    try {
      const active = beginDraftDictation("bot:removed:thread");
      writeComposerDraft("bot:removed:thread", "text", null);
      writeComposerDraft("group:kept", "keep", null);
      other.postMessage("bot:removed");
      await vi.waitFor(() => expect(active()).toBe(false));
      expect(discard.mock.calls).toEqual([["removed"]]);
      expect(readComposerDraft("bot:removed:thread")).toBe("");
      expect(readComposerDraft("group:kept")).toBe("keep");
      other.postMessage("group:kept");
      await vi.waitFor(() => expect(composerHoldsUnsavedWork()).toBe(false));
    } finally {
      close?.();
      other.close();
      forgetUnsavedDrafts({ botId: "removed" });
      forgetUnsavedDrafts({ groupId: "kept" });
    }
  });

  it("keeps raw text and restores exact, versioned occurrence bindings", () => {
    const storage = memoryStorage();
    const bindings = [
      { start: 0, end: 4, mention: { kind: "bot" as const, id: "bot-bob", name: "Bob" } },
      { start: 9, end: 13, mention: { kind: "group" as const, id: "group-bob", name: "Bob" } },
    ];
    writeComposerDraft("thread", "@Bob and @Bob", storage, bindings);
    expect(storage.getItem(composerDraftStorageKey("thread"))).toBe("@Bob and @Bob");
    expect(readComposerDraftBindings("thread", storage)).toEqual(bindings);
    writeComposerDraft("thread", "@Bob and @Bob", storage);
    expect(readComposerDraftBindings("thread", storage)).toEqual(bindings);
    writeComposerDraft("thread", "new text", storage);
    expect(readComposerDraftBindings("thread", storage)).toEqual([]);
  });

  it("preserves legacy raw drafts and discards stale or unsupported metadata only", () => {
    const storage = memoryStorage({ [composerDraftStorageKey("thread")]: "@Bob" });
    expect(readComposerDraftBindings("thread", storage)).toEqual([]);
    for (const record of [
      { version: 1, text: "different", bindings: [] },
      { version: 2, text: "@Bob", bindings: [] },
    ]) {
      storage.setItem(composerDraftBindingsKey("thread"), JSON.stringify(record));
      expect(readComposerDraftBindings("thread", storage)).toEqual([]);
      expect(readComposerDraft("thread", storage)).toBe("@Bob");
      expect(storage.getItem(composerDraftBindingsKey("thread"))).toBeNull();
    }
    storage.setItem(composerDraftBindingsKey("thread"), "broken json");
    expect(readComposerDraftBindings("thread", storage)).toEqual([]);
    expect(readComposerDraft("thread", storage)).toBe("@Bob");
  });

  it("does not clear a newer same-text binding written by another tab when a send accepts", () => {
    const storage = memoryStorage();
    vi.stubGlobal("localStorage", storage);
    try {
      const group = [
        { start: 0, end: 4, mention: { kind: "group" as const, id: "group", name: "Bob" } },
      ];
      const bot = [{ start: 0, end: 4, mention: { kind: "bot" as const, id: "bot", name: "Bob" } }];
      writeComposerDraft("thread", "@Bob", storage, group);
      const submitted = beginComposerDraftSubmission("thread", "@Bob");
      storage.setItem(
        composerDraftBindingsKey("thread"),
        JSON.stringify({ version: 1, text: "@Bob", bindings: bot }),
      );
      settleComposerDraftSubmission("thread", submitted, true);
      expect(readComposerDraft("thread", storage)).toBe("@Bob");
      expect(readComposerDraftBindings("thread", storage)).toEqual(bot);
      const accepted = beginComposerDraftSubmission("thread", "@Bob");
      settleComposerDraftSubmission("thread", accepted, true);
      expect(readComposerDraft("thread", storage)).toBe("");
      expect(storage.getItem(composerDraftBindingsKey("thread"))).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps a newer same-text binding from another tab when late words join an in-flight send", () => {
    const storage = memoryStorage();
    vi.stubGlobal("localStorage", storage);
    try {
      const group = [
        { start: 0, end: 4, mention: { kind: "group" as const, id: "group", name: "Bob" } },
      ];
      const bot = [{ start: 0, end: 4, mention: { kind: "bot" as const, id: "bot", name: "Bob" } }];
      writeComposerDraft("thread", "@Bob", storage, group);
      const submitted = beginComposerDraftSubmission("thread", "@Bob");
      // Another tab binds the same text to another mention while the send is in flight.
      storage.setItem(
        composerDraftBindingsKey("thread"),
        JSON.stringify({ version: 1, text: "@Bob", bindings: bot }),
      );
      appendComposerDraftText("thread", "new words");
      settleComposerDraftSubmission("thread", submitted, true);
      expect(readComposerDraft("thread", storage)).toBe("@Bob new words");
      expect(readComposerDraftBindings("thread", storage)).toEqual(bot);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("legacy send envelope cleanup", () => {
  function browserStorage() {
    const map = new Map<string, string>();
    return {
      get length() {
        return map.size;
      },
      key: (index: number) => [...map.keys()][index] ?? null,
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => {
        map.set(key, value);
      },
      removeItem: (key: string) => {
        map.delete(key);
      },
    };
  }

  it("removes envelopes for unopened chats on upgrade while preserving drafts and nonces", async () => {
    const storage = browserStorage();
    storage.setItem("rakazo.composerSend.bot:old", "private payload");
    storage.setItem("rakazo.composerSend.group:old", "private reply");
    storage.setItem("rakazo.composerDraft.bot:old", "draft");
    storage.setItem("rakazo.composerNonce.bot:old", "nonce");
    storage.setItem("unrelated", "keep");
    vi.stubGlobal("localStorage", storage);
    try {
      vi.resetModules();
      await import("./composer-draft.js");
      expect(storage.length).toBe(3);
      expect(storage.getItem("rakazo.composerDraft.bot:old")).toBe("draft");
      expect(storage.getItem("rakazo.composerNonce.bot:old")).toBe("nonce");
      expect(storage.getItem("unrelated")).toBe("keep");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not block idle updates with a question card's saved answers", () => {
    vi.stubGlobal("localStorage", browserStorage());
    try {
      const card = askDraftKey({ botId: "asked" }, "message-1");
      writeComposerDraft(card, "answers");
      expect(readComposerDraft(card)).toBe("answers");
      expect(hasUnsentComposerDraft()).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    ["clearing", forgetAskDrafts],
    ["deleting", forgetUnsavedDrafts],
  ])("%s a chat forgets its question cards' answers only", (_, forget) => {
    vi.stubGlobal("localStorage", browserStorage());
    try {
      const [card, other] = ["mine", "other"].map((groupId) =>
        askDraftKey({ groupId }, "message-1"),
      ) as [string, string];
      writeComposerDraft(card, "answers");
      writeComposerDraft(other, "answers");
      forget({ groupId: "mine" });
      expect(readComposerDraft(card)).toBe("");
      expect(readComposerDraft(other)).toBe("answers");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not block idle updates with saved drafts from a deleted chat", () => {
    const storage = browserStorage();
    vi.stubGlobal("localStorage", storage);
    try {
      writeComposerDraft("bot:one:private", "draft");
      writeComposerDraft("bot:one:shared", "other draft");
      writeComposerRetryNonce("bot:one:private", "nonce");
      writeComposerDraft("bot:one-more:shared", "keep");
      forgetUnsavedDrafts({ botId: "one" });
      expect(readComposerDraft("bot:one-more:shared")).toBe("keep");
      writeComposerDraft("bot:one-more:shared", "");
      expect(hasUnsentComposerDraft()).toBe(false);
      expect(readComposerRetryNonce("bot:one:private")).toBeNull();
    } finally {
      clearComposerDrafts();
      vi.unstubAllGlobals();
    }
  });

  it("removes legacy and current composer records on sign out or account deletion", () => {
    const storage = browserStorage();
    for (const namespace of [
      "composerSend",
      "composerDraft",
      "composerNonce",
      "composerBindings",
    ]) {
      storage.setItem(`rakazo.${namespace}.bot:old`, "private");
      storage.setItem(`rakazo.${namespace}.group:old`, "private");
    }
    storage.setItem("unrelated", "keep");
    vi.stubGlobal("localStorage", storage);
    try {
      clearComposerDrafts();
      expect(storage.length).toBe(1);
      expect(storage.getItem("unrelated")).toBe("keep");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("migrates a legacy bot:<id> draft once into the first thread-qualified key", () => {
    const storage = browserStorage();
    const binding = {
      start: 0,
      end: 4,
      mention: { kind: "bot" as const, id: "bot-2", name: "Ada" },
    };
    storage.setItem("rakazo.composerDraft.bot:bot-1", "@Ada follow up");
    storage.setItem(
      "rakazo.composerBindings.bot:bot-1",
      JSON.stringify({ version: 1, text: "@Ada follow up", bindings: [binding] }),
    );
    storage.setItem("rakazo.composerNonce.bot:bot-1", "nonce-1");

    expect(readComposerDraft("bot:bot-1:thread-shared", storage)).toBe("@Ada follow up");
    expect(readComposerDraftBindings("bot:bot-1:thread-shared", storage)).toEqual([binding]);
    expect(readComposerRetryNonce("bot:bot-1:thread-shared", storage)).toBe("nonce-1");
    expect(storage.getItem("rakazo.composerDraft.bot:bot-1")).toBeNull();
    // Moving to a private chat thread later starts clean rather than re-reading the legacy entry.
    expect(readComposerDraft("bot:bot-1:thread-private", storage)).toBe("");
  });
});
