import { DatabaseSync } from "node:sqlite";
import { displayIdentityResult, displayMessageBlock } from "@rakazo/core";
import { identityLabels } from "@rakazo/i18n/identity-display";
import { beforeEach, expect, it, vi } from "vitest";
import type { MobileMe, MobileSnapshot, MobileSpaceNavigation } from "../api/mobile-types";
import type { VerifiedScope } from "../api/verified-scope";
import type { LocalDbConnection, LocalDbParam } from "../cache/local-db";
import { localCacheDb } from "../cache/local-db";
import { resetI18nForTests } from "../i18n/i18n";
import type { SavedChatsScope } from "./saved-chats";
import {
  clearSavedChats,
  currentSavedChatsScope,
  loadSavedInbox,
  primeSavedChatsScope,
  readSavedInbox,
  readSavedThread,
  SAVED_CHAT_MAX_BYTES,
  SAVED_CHAT_MESSAGES,
  SAVED_CHATS,
  SAVED_CHATS_MAX_BYTES,
  savedChatsScope,
  savedChatTarget,
  saveInbox,
  writeSavedInbox,
  writeSavedThread,
} from "./saved-chats";

const state = vi.hoisted(() => ({
  files: new Map<string, string>(),
  written: new Map<string, number>(),
  current: true,
  verified: null as Omit<SavedChatsScope, "namespace"> | null,
  selection: "space-a" as string | null,
  namespace: "ns-1",
}));
vi.mock("../artifacts/artifact-cache-session", () => ({
  artifactCacheSession: async () => state.namespace,
}));
vi.mock("../api/api", () => ({
  currentApiBase: () => "https://api.example.test",
  selectedSpaceId: () => state.selection,
}));
vi.mock("../api/verified-scope", async (importOriginal) => {
  const original = await importOriginal<typeof import("../api/verified-scope")>();
  return {
    ...original,
    isVerifiedScopeCurrent: (scope: VerifiedScope) =>
      state.current && original.isVerifiedScopeCurrent(scope),
    verifiedScope: async () => {
      throw new Error("offline");
    },
  };
});
vi.mock("../api/session", () => ({
  currentSessionGeneration: () => 1,
  loadSessionToken: async () => "fake-token",
  loadVerifiedScope: async () => state.verified,
  saveVerifiedScope: vi.fn(),
}));
vi.mock("expo-file-system", () => {
  class Directory {
    uri: string;
    get name() {
      return this.uri.split("/").at(-1)!;
    }
    get exists() {
      return [...state.files.keys()].some((path) => path.startsWith(`${this.uri}/`));
    }
    constructor(...parts: Array<string | { uri: string }>) {
      this.uri = parts.map((part) => (typeof part === "string" ? part : part.uri)).join("/");
    }
    create() {}
    list() {
      const names = new Set(
        [...state.files.keys()]
          .filter((path) => path.startsWith(`${this.uri}/`))
          .map((path) => path.slice(this.uri.length + 1).split("/")[0]!),
      );
      return [...names].map((name) =>
        state.files.has(`${this.uri}/${name}`) ? new File(this, name) : new Directory(this, name),
      );
    }
    delete() {
      for (const path of [...state.files.keys()]) {
        if (path.startsWith(`${this.uri}/`)) state.files.delete(path);
      }
    }
  }
  class File extends Directory {
    override get exists() {
      return state.files.has(this.uri);
    }
    override create() {}
    override delete() {
      state.files.delete(this.uri);
    }
    get lastModified() {
      return state.written.get(this.uri) ?? 0;
    }
    get size() {
      return new TextEncoder().encode(state.files.get(this.uri) ?? "").length;
    }
    textSync() {
      return state.files.get(this.uri);
    }
    writeSync(value: string) {
      state.files.set(this.uri, value);
      state.written.set(this.uri, state.written.size + 1);
    }
  }
  return { Directory, File, Paths: { cache: "cache" } };
});

const scope: SavedChatsScope = {
  apiBase: "https://api.example.test",
  userId: "user-a",
  spaceId: "space-a",
  sessionGeneration: 1,
  selectionId: "space-a",
  namespace: "ns-1",
};
const me = {
  userId: "user-a",
  spaceId: "space-a",
  name: "Ada Example",
  email: "ada@example.test",
} as MobileMe;
const bot = {
  id: "bot-a",
  name: "Alpha",
  notifyOnFinish: true,
  threadId: "thread-bot-a",
  updatedAt: "2026-10-10T12:30:00.000Z",
  sectionId: "section-a",
  parentBotId: "parent-a",
  // Kept, so an offline inbox still leaves a snoozed chat out of the list.
  snoozedUntil: "2026-10-11T09:00:00.000Z",
};
const group = {
  id: "group-a",
  name: "Team",
  members: [],
  preview: "",
  updatedAt: "2026-10-10T12:30:00.000Z",
  snoozedUntil: "2026-10-11T09:00:00.000Z",
};
const navigation = {
  current: {
    id: "space-a",
    name: "Personal",
    bots: [
      {
        ...bot,
        instructions: "Private bot instructions",
        teamChatRules: "Private rules",
        threadStatus: "running",
      },
    ],
    groups: [{ ...group, createdAt: "2026-10-01T09:00:00.000Z" }],
    externalConversations: [],
    botSections: [],
  },
  spaces: [],
} as unknown as MobileSpaceNavigation;
function thread(count: number, botId = "bot-a"): MobileSnapshot {
  return {
    botId,
    threadId: `thread-${botId}`,
    cursor: 42,
    olderCursor: 7,
    run: { id: "run-a", status: "running" },
    activeRuns: [{ id: "run-a", status: "running" }],
    messages: Array.from({ length: count }, (_, index) => ({
      id: `m-${index}`,
      role: index % 2 ? "bot" : "user",
      blocks: [{ kind: "text", text: `message ${index}` }],
    })) as MobileSnapshot["messages"],
  };
}

beforeEach(() => {
  state.files.clear();
  state.written.clear();
  state.current = true;
  state.verified = null;
  state.selection = "space-a";
  state.namespace = "ns-1";
});

const verified = { ...scope };
it("does not restore the old transcript when the same bot changes chats", () => {
  const snapshot = thread(1);
  writeSavedThread(scope, "bot:bot-a", snapshot);
  expect(readSavedThread(scope, "bot:bot-a", "new-thread")).toBeNull();
  expect(readSavedThread(scope, "bot:bot-a", snapshot.threadId)?.messages).toHaveLength(1);
});

it("round trips only what the inbox shows", () => {
  expect(readSavedInbox(scope)).toBeNull();
  writeSavedInbox(scope, navigation, me);
  expect(readSavedInbox(scope)?.bots).toEqual([bot]);
  expect(readSavedInbox(scope)?.groups).toEqual([group]);
  const [contents] = [...state.files.values()];
  expect(contents).not.toContain("Private");
  writeSavedThread(scope, "bot:bot-a", thread(SAVED_CHAT_MESSAGES + 1));
  const saved = readSavedThread(scope, "bot:bot-a")!;
  expect(saved.messages).toHaveLength(SAVED_CHAT_MESSAGES);
  expect(saved.run).toBeNull();
  // The event cursor is retained so a failed opening fetch can resume the subscription from
  // the saved watermark instead of replaying from -1 (rakazo#8448).
  expect(saved.cursor).toBe(42);
});

it.each([{ apiBase: "https://other.example.test" }, { userId: "user-b" }, { spaceId: "space-b" }])(
  "never reads another scope %j",
  (change) => {
    writeSavedInbox(scope, navigation, me);
    expect(readSavedInbox({ ...scope, ...change })).toBeNull();
  },
);

it("omits hidden credential settings and protected answers from saved secret requests", () => {
  const snapshot = thread(1);
  snapshot.messages[0]!.blocks = [
    {
      kind: "ask",
      text: "API credential",
      input: "secret",
      purpose: "api_key",
      status: "answered",
      credential: {
        name: "service-key",
        origin: "https://service.example.test",
        auth: { type: "basic", username: "private-placeholder" },
      },
      detail: "hidden-placeholder",
      answer: "protected-placeholder",
    },
    { kind: "ask", text: "Question", answer: "Visible answer", status: "answered" },
  ];
  writeSavedThread(scope, "bot:bot-a", snapshot);
  const saved = readSavedThread(scope, "bot:bot-a")!;
  expect(saved.messages[0]!.blocks).toEqual([
    {
      kind: "ask",
      text: "API credential",
      input: "secret",
      purpose: "api_key",
      status: "answered",
    },
    snapshot.messages[0]!.blocks[1],
  ]);
  const contents = [...state.files.values()].join("");
  for (const value of ["private-placeholder", "hidden-placeholder", "protected-placeholder"])
    expect(contents).not.toContain(value);
  expect(snapshot.messages[0]!.blocks[0]).toHaveProperty("credential");
});

it("deletes the old cache format, including other scopes, before restoring saved chats", async () => {
  state.files.set("cache/saved-chats-v1/old-session/space-a/inbox.json", "private-placeholder");
  state.files.set("cache/saved-chats-v1/other-session/space-b/bot.json", "private-placeholder");
  state.verified = verified;
  expect(await loadSavedInbox()).toBeNull();
  expect(state.files.size).toBe(0);
  writeSavedThread(scope, "bot:bot-a", thread(1));
  expect([...state.files.keys()][0]).toContain("saved-chats-v2");
});

it("knows a Space's scope once read, while the session and selection still match", async () => {
  state.verified = verified;
  state.selection = "space-c";
  expect(currentSavedChatsScope()).toBeNull();
  const read = await savedChatsScope();

  expect(currentSavedChatsScope()).toEqual(read);
  state.selection = "space-d";
  expect(currentSavedChatsScope()).toBeNull();
  state.selection = "space-c";
  state.current = false;
  expect(currentSavedChatsScope()).toBeNull();
});

it("primes a Space's scope after switching servers before verifiedScope has been fetched", async () => {
  state.verified = null;
  state.selection = "space-switched";
  expect(currentSavedChatsScope()).toBeNull();

  const primed = await primeSavedChatsScope({
    apiBase: "https://api.example.test",
    userId: "user-1",
    spaceId: "space-switched",
  });
  expect(primed).toMatchObject({
    apiBase: "https://api.example.test",
    userId: "user-1",
    spaceId: "space-switched",
    namespace: "ns-1",
  });
  expect(currentSavedChatsScope()).toEqual(primed);

  expect(
    await primeSavedChatsScope({
      apiBase: "https://other.example.test",
      userId: "user-1",
      spaceId: "space-switched",
    }),
  ).toBeNull();
});

it("primes the tapped chat's Space without changing the selected Space's scope", async () => {
  state.verified = null;
  state.selection = "space-last-used";

  await primeSavedChatsScope({
    apiBase: "https://api.example.test",
    userId: "user-1",
    spaceId: "space-tapped",
  });
  expect(currentSavedChatsScope()).toBeNull();

  state.selection = "space-tapped";
  expect(currentSavedChatsScope()).toMatchObject({
    spaceId: "space-tapped",
    selectionId: "space-tapped",
  });
});

it("never reads what an earlier session of the same account left behind", async () => {
  // A wipe failed; signing in again rotates the namespace, so the old files are unreachable.
  state.verified = verified;
  writeSavedThread((await savedChatsScope())!, "bot:bot-a", thread(2));
  writeSavedInbox((await savedChatsScope())!, navigation, me);
  state.namespace = "ns-2";
  expect(readSavedThread((await savedChatsScope())!, "bot:bot-a")).toBeNull();
  expect(await loadSavedInbox()).toBeNull();
});

it("rejects oversized files on both write and read", () => {
  const huge = thread(1);
  huge.messages[0]!.blocks = [{ kind: "text", text: "x".repeat(SAVED_CHAT_MAX_BYTES) }];
  writeSavedThread(scope, "bot:bot-a", huge);
  expect(state.files.size).toBe(0);
  writeSavedThread(scope, "bot:bot-a", thread(1));
  const path = [...state.files.keys()][0]!;
  state.files.set(path, "x".repeat(SAVED_CHAT_MAX_BYTES + 1));
  expect(readSavedThread(scope, "bot:bot-a")).toBeNull();
});

it("caps total bytes across Spaces before admitting another transcript", () => {
  for (let index = 0; index < 40; index++) {
    const snapshot = thread(1, `bot-${index}`);
    snapshot.messages[0]!.blocks = [{ kind: "text", text: "x".repeat(700_000) }];
    writeSavedThread({ ...scope, spaceId: `space-${index}` }, `bot:bot-${index}`, snapshot);
  }
  const bytes = [...state.files.values()].reduce(
    (sum, text) => sum + new TextEncoder().encode(text).length,
    0,
  );
  expect(bytes).toBeLessThanOrEqual(SAVED_CHATS_MAX_BYTES);
  expect(state.files.size).toBeLessThan(SAVED_CHATS);
  expect(readSavedThread(scope, "bot:bot-0")).toBeNull();
});

it("drops the saved copies of chats a listed Space no longer has", async () => {
  const save = (target: { botId?: string; groupId?: string }, spaceId = "space-a") =>
    writeSavedThread({ ...scope, spaceId }, savedChatTarget(target), { ...thread(1), ...target });
  save({ botId: "bot-a" });
  save({ botId: "bot-gone" });
  save({ botId: undefined, groupId: "group-a" });
  save({ botId: undefined, groupId: "group-gone" });
  save({ botId: "bot-b" }, "space-unlisted");
  const spaces = [{ id: "space-a", bots: [bot], groups: [group] }];
  saveInbox(scope, { ...navigation, spaces } as unknown as MobileSpaceNavigation, me);

  const saved = () =>
    [...state.files.keys()].map((path) => decodeURIComponent(path.split("/").at(-1)!)).sort();
  await vi.waitFor(() =>
    expect(saved()).toEqual([
      "bot:bot-a.json",
      "bot:bot-b.json",
      "group:group-a.json",
      "inbox.json",
    ]),
  );
});

it("clears everything", () => {
  writeSavedInbox(scope, navigation, me);
  writeSavedThread(scope, "bot:bot-a", thread(1));
  clearSavedChats();
  expect(state.files.size).toBe(0);
  expect(readSavedInbox(scope)).toBeNull();
});

it("guards legacy names restored while offline", () => {
  const legacy = structuredClone(navigation);
  legacy.current.bots[0]!.name = "__TestTok1__";
  legacy.current.groups[0]!.name = "c123456789012345678901234";
  writeSavedInbox(scope, legacy, me);
  expect(readSavedInbox(scope)?.bots[0]?.name).toBe("Bot");
  expect(readSavedInbox(scope)?.groups[0]?.name).toBe("Group");
});

it("uses translated labels for legacy offline message metadata", () => {
  resetI18nForTests("ru");
  try {
    const snapshot = thread(1);
    snapshot.messages[0]!.blocks = [
      {
        kind: "bot_message_received",
        fromBotId: "bot",
        fromBotName: "__TestTok1__",
        text: "Keep __TestTok1__ literal",
      },
    ];
    writeSavedThread(scope, "bot:bot-a", snapshot);
    expect(readSavedThread(scope, "bot:bot-a")?.messages[0]?.blocks[0]).toMatchObject({
      fromBotName: "Бот",
      text: "Keep __TestTok1__ literal",
    });
  } finally {
    resetI18nForTests();
  }
});

it("stores source names and relocalizes inbox and thread fallbacks after an offline language switch", () => {
  resetI18nForTests("ru");
  try {
    const legacy = structuredClone(navigation);
    legacy.current.bots[0]!.name = "__TestTok1__";
    legacy.current.groups[0]!.name = "__TestTok1__";
    const projected = displayIdentityResult(
      ["spaces", "list"],
      legacy,
      identityLabels(),
    ) as MobileSpaceNavigation;
    writeSavedInbox(scope, projected, me);
    const snapshot = thread(1);
    snapshot.messages[0]!.blocks = [
      displayMessageBlock(
        {
          kind: "bot_message_received",
          fromBotId: "bot",
          fromBotName: "__TestTok1__",
          text: "Keep literal text",
        },
        identityLabels(),
      ),
    ];
    snapshot.groupName = "__TestTok1__";
    const shown = displayIdentityResult(
      ["threads", "get"],
      snapshot,
      identityLabels(),
    ) as MobileSnapshot;
    // Live updates spread the snapshot and message metadata before the next cache save.
    writeSavedThread(scope, "bot:bot-a", {
      ...shown,
      messages: shown.messages.map((message) => ({
        ...message,
        blocks: message.blocks.map((block) => ({ ...block })),
      })),
    });
    expect([...state.files.values()].join("\n")).not.toContain("Бот");
    expect([...state.files.values()].join("\n")).not.toContain("Группа");
    resetI18nForTests("de");
    expect(readSavedInbox(scope)?.groups[0]?.name).toBe("Gruppe");
    expect(readSavedThread(scope, "bot:bot-a")?.groupName).toBe("Gruppe");
    // A genuine name equal to a translated noun stays literal.
    legacy.current.groups[0]!.name = "Группа";
    writeSavedInbox(scope, legacy, me);
    expect(readSavedInbox(scope)?.groups[0]?.name).toBe("Группа");
  } finally {
    resetI18nForTests();
  }
});

it("uses SQLite when available without touching expo-file-system", () => {
  const raw = new DatabaseSync(":memory:");
  const connection: LocalDbConnection = {
    execSync: (source) => raw.exec(source),
    runSync: (source, ...params: LocalDbParam[]) => raw.prepare(source).run(...params),
    getFirstSync: <T>(source: string, ...params: LocalDbParam[]) =>
      (raw.prepare(source).get(...params) as T | undefined) ?? null,
    getAllSync: <T>(source: string, ...params: LocalDbParam[]) =>
      raw.prepare(source).all(...params) as T[],
    withTransactionSync: (task) => {
      raw.exec("BEGIN");
      try {
        task();
        raw.exec("COMMIT");
      } catch (error) {
        raw.exec("ROLLBACK");
        throw error;
      }
    },
  };
  localCacheDb.setConnectionForTests(connection);
  try {
    writeSavedInbox(scope, navigation, me);
    writeSavedThread(scope, "bot:bot-a", thread(2));
    localCacheDb.flushPendingWrites();
    expect(state.files.size).toBe(0);
    expect(readSavedInbox(scope)?.bots).toEqual([bot]);
    expect(readSavedThread(scope, "bot:bot-a")?.messages).toHaveLength(2);
    clearSavedChats();
    expect(readSavedInbox(scope)).toBeNull();
    expect(readSavedThread(scope, "bot:bot-a")).toBeNull();
  } finally {
    localCacheDb.setConnectionForTests(undefined);
  }
});
