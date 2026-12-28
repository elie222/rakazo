import {
  ATTACHMENT_MAX_COUNT,
  MAX_REPLY_QUOTES,
  messageTextFits,
  REPLY_QUOTE_COMMENT_MAX_LENGTH,
  truncateReplyQuote,
} from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging/best-effort";
import type { Result, Sources, Storage } from "../../app.contract.d.ts";
import { KEPT, Refusal, reply, rethrowBake, serverBase } from "../api/client.ts";
import type { SharedAttachment } from "./shared-attachments.ts";
import {
  isNativeShareId,
  isSharedAttachmentPath,
  readSharedAttachments,
  recoverSharedAttachments,
  releaseSharedAttachments,
} from "./shared-attachments.ts";

type Draft = Result<"composerDraft">;
type Saved = Omit<Draft, "visit"> & { side?: { parent: string; anchor: string; id: string } };

/**
 * Where unsent words and the bots they picked wait, one per chat. Incoming share copies
 * are kept here across launches. Other picked files still live only in scratch storage.
 */
export const DRAFTS_FILE = "app:/data/composer-drafts.json";
const DRAFTS_LOCK = "app:/data/composer-drafts.lock";

const EMPTY: Saved = {
  sharedRevision: 0,
  text: "",
  pageId: "",
  pageTitle: "",
  mentioned: [],
  mentionedNames: [],
  paths: [],
  names: [],
  types: [],
  quotes: [],
};

type Incoming = { id: string; text: string; files: SharedAttachment[]; incomplete: boolean };
const NO_INCOMING: Incoming = { id: "", text: "", files: [], incomplete: false };

type DraftStore = {
  drafts: Map<string, Saved>;
  incoming: Incoming[];
  lastNativeShare: string;
  captureGeneration: number;
};

const emptyStore = (): DraftStore => ({
  drafts: new Map(),
  incoming: [],
  lastNativeShare: "",
  captureGeneration: 0,
});
let drafts: Promise<DraftStore> | null = null;
let writing: Promise<void> | null = null;
type DraftWrite = {
  key?: string;
  shares?: boolean;
  clear?: boolean;
  removed?: string[];
  retry?: boolean;
};
let unwritten: DraftWrite[] = [];

const chatKey = (kind: string, id: string) => `${kind}:${id}`;

function attachmentLists(files: SharedAttachment[]): Pick<Saved, "paths" | "names" | "types"> {
  return {
    paths: files.map((file) => file.path),
    names: files.map((file) => file.name),
    types: files.map((file) => file.type),
  };
}

function draftAttachments({ paths, names, types }: Saved): SharedAttachment[] {
  return paths.map((path, index) => ({ path, name: names[index] ?? "", type: types[index] ?? "" }));
}

function persistentAttachments(draft: Saved): SharedAttachment[] {
  return draftAttachments(draft).filter(({ path }) => isSharedAttachmentPath(path));
}

function draftAttachmentPaths(local: DraftStore): string[] {
  return Array.from(local.drafts.values()).flatMap((draft) => draft.paths);
}

function incomingAttachmentPaths(local: DraftStore): string[] {
  return local.incoming.flatMap(({ files }) => files.map(({ path }) => path));
}

async function readDrafts(storage: Storage, recoverAttachments = true): Promise<DraftStore> {
  try {
    const record = JSON.parse(new TextDecoder().decode(await storage.fs.readFile(DRAFTS_FILE)));
    if (record?.version !== 1) return emptyStore();
    if (typeof record.drafts !== "object" || !record.drafts || Array.isArray(record.drafts)) {
      if (recoverAttachments)
        await bestEffort("recover Exact shared attachments", recoverSharedAttachments(storage, []));
      return emptyStore();
    }
    const drafts = new Map(
      Object.entries(
        record.drafts as Record<string, Partial<Saved> & { sharedFiles?: unknown }>,
      ).flatMap(([key, saved]) =>
        typeof saved?.text === "string"
          ? [
              [
                key,
                {
                  ...EMPTY,
                  text: saved.text,
                  ...(typeof saved.side?.parent === "string" &&
                  typeof saved.side.anchor === "string" &&
                  typeof saved.side.id === "string"
                    ? { side: saved.side }
                    : {}),
                  sharedRevision:
                    typeof saved.sharedRevision === "number" &&
                    Number.isSafeInteger(saved.sharedRevision) &&
                    saved.sharedRevision >= 0
                      ? saved.sharedRevision
                      : 0,
                  ...pickedOf(saved),
                  ...attachmentLists(readSharedAttachments(saved.sharedFiles)),
                  quotes: restoreQuotes(saved.quotes),
                  ...(typeof saved.pageId === "string" && typeof saved.pageTitle === "string"
                    ? { pageId: saved.pageId, pageTitle: saved.pageTitle }
                    : {}),
                },
              ],
            ]
          : [],
      ),
    );
    const incoming: unknown[] = Array.isArray(record.incoming)
      ? record.incoming
      : [record.incoming];
    const local: DraftStore = {
      ...emptyStore(),
      drafts,
      lastNativeShare:
        typeof record.lastNativeShare === "string" && isNativeShareId(record.lastNativeShare)
          ? record.lastNativeShare
          : "",
      incoming: incoming.flatMap((value) => {
        if (!value || typeof value !== "object") return [];
        const { id, text, files, incomplete } = value as Partial<Incoming>;
        const attached = readSharedAttachments(files);
        return typeof id === "string" && id && typeof text === "string" && (text || attached.length)
          ? [{ id, text, files: attached, incomplete: incomplete === true }]
          : [];
      }),
    };
    if (!recoverAttachments) return local;
    const present = await bestEffort(
      "recover Exact shared attachments",
      recoverSharedAttachments(storage, [
        ...draftAttachmentPaths(local),
        ...incomingAttachmentPaths(local),
      ]),
    );
    if (present) {
      for (const draft of local.drafts.values()) {
        Object.assign(
          draft,
          attachmentLists(persistentAttachments(draft).filter(({ path }) => present.has(path))),
        );
      }
      local.incoming = local.incoming.flatMap((share) => {
        const files = share.files.filter(({ path }) => present.has(path));
        return share.text || files.length
          ? [
              {
                ...share,
                files,
                incomplete: share.incomplete || files.length !== share.files.length,
              },
            ]
          : [];
      });
    }
    return local;
  } catch (error) {
    rethrowBake(error);
    if (error instanceof SyntaxError || (error as { code?: string } | null)?.code === "ENOENT") {
      if (recoverAttachments)
        await bestEffort("recover Exact shared attachments", recoverSharedAttachments(storage, []));
    } else if (!recoverAttachments) throw error;
    else console.warn("Could not read saved drafts.");
    return emptyStore();
  }
}

function pickedOf(saved: Partial<Saved>): Pick<Saved, "mentioned" | "mentionedNames"> {
  const strings = (list: unknown) =>
    Array.isArray(list) && list.every((entry) => typeof entry === "string") ? list : [];
  const mentioned = strings(saved.mentioned);
  const mentionedNames = strings(saved.mentionedNames);
  return mentioned.length === mentionedNames.length
    ? { mentioned, mentionedNames }
    : { mentioned: [], mentionedNames: [] };
}

function restoreQuotes(value: unknown): Saved["quotes"] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, MAX_REPLY_QUOTES).flatMap((quote, index) => {
    if (
      typeof quote?.messageId !== "string" ||
      typeof quote.text !== "string" ||
      typeof quote.comment !== "string"
    )
      return [];
    const text = truncateReplyQuote(quote.text.trim());
    return text
      ? [
          {
            id: typeof quote.id === "string" && quote.id ? quote.id : `stored:${index}`,
            messageId: quote.messageId,
            text,
            comment: quote.comment.slice(0, REPLY_QUOTE_COMMENT_MAX_LENGTH),
          },
        ]
      : [];
  });
}

function sameQuotes(left: Saved["quotes"], right: Saved["quotes"]): boolean {
  return (
    left.length === right.length &&
    left.every((quote, index) => {
      const other = right[index];
      return (
        quote.id === other?.id &&
        quote.messageId === other.messageId &&
        quote.text === other.text &&
        quote.comment === other.comment
      );
    })
  );
}

function loaded(storage: Storage): Promise<DraftStore> {
  if (!drafts) {
    const read = readDrafts(storage);
    drafts = read;
    read.catch(() => {
      if (drafts === read) drafts = null;
    });
  }
  return drafts;
}

/** A native window applies just its edits to the shared file while holding the file's lock. */
async function writeDraftBatch(
  storage: Storage,
  local: DraftStore,
  edits: DraftWrite[],
): Promise<void> {
  const lock = exactHost() === "native" ? await storage.fs.flock(DRAFTS_LOCK) : null;
  try {
    const stored = lock ? await readDrafts(storage, false) : local;
    const removed = edits.flatMap((edit) => edit.removed ?? []);
    if (lock) {
      if (edits.some(({ clear }) => clear)) {
        removed.push(...draftAttachmentPaths(stored));
        if (edits.some(({ clear, shares }) => clear && shares))
          removed.push(...incomingAttachmentPaths(stored));
        stored.drafts.clear();
      }
      for (const { key } of edits) {
        if (key === undefined) continue;
        const draft = local.drafts.get(key);
        if (draft) stored.drafts.set(key, draft);
        else stored.drafts.delete(key);
      }
      if (edits.some(({ shares }) => shares)) {
        stored.incoming = local.incoming;
        stored.lastNativeShare = local.lastNativeShare;
      }
    }
    const kept = Object.fromEntries(
      [...stored.drafts].flatMap(([key, draft]) => {
        const { text, mentioned, mentionedNames, pageId, pageTitle, quotes, sharedRevision } =
          draft;
        const sharedFiles = persistentAttachments(draft);
        if (!text && !quotes.length && !sharedRevision && !sharedFiles.length) return [];
        return [
          [
            key,
            {
              text,
              mentioned,
              mentionedNames,
              sharedRevision,
              ...(draft.side ? { side: draft.side } : {}),
              ...(pageId ? { pageId, pageTitle } : {}),
              ...(quotes.length ? { quotes } : {}),
              ...(sharedFiles.length ? { sharedFiles } : {}),
            },
          ],
        ];
      }),
    );
    await storage.fs.atomicWriteFile(
      DRAFTS_FILE,
      new TextEncoder().encode(
        JSON.stringify({
          version: 1,
          drafts: kept,
          incoming: stored.incoming,
          lastNativeShare: stored.lastNativeShare,
        }),
      ),
    );
    if (removed.length) {
      const attached = new Set([
        ...draftAttachmentPaths(stored),
        ...incomingAttachmentPaths(stored),
      ]);
      await releaseSharedAttachments(
        storage,
        [...new Set(removed)].filter((path) => !attached.has(path)),
      );
    }
  } finally {
    await lock?.unlock();
  }
}

/** Drain edits in order within a window, including edits made while a write is in flight. */
function writeDrafts(storage: Storage, local: DraftStore, edit: DraftWrite): Promise<void> {
  unwritten.push(edit);
  if (writing) return writing;
  writing = (async () => {
    while (unwritten.length) {
      const edits = unwritten.slice();
      try {
        await writeDraftBatch(storage, local, edits);
      } catch (error) {
        // Interactive writes roll back in their callers. Background saves stay dirty for the next write.
        unwritten = unwritten.filter(({ retry }) => retry);
        throw error;
      }
      unwritten.splice(0, edits.length);
    }
  })().finally(() => {
    writing = null;
  });
  return writing;
}

async function saveDraftChanges(
  storage: Storage,
  local: DraftStore,
  key: string,
  removed: string[],
): Promise<void> {
  try {
    await writeDrafts(storage, local, { key, removed, retry: true });
  } catch (error) {
    rethrowBake(error);
    console.warn("Could not save drafts.");
  }
}

/** A new bot's first message waits as a draft even if the person closes the screen that created it. */
export async function keepNewBotDraft(
  storage: Storage,
  botId: string,
  text: string,
  isCurrent: () => boolean,
): Promise<void> {
  const local = await loaded(storage);
  const key = chatKey("bot", botId);
  if (!isCurrent() || local.drafts.has(key)) return;
  const draft = { ...EMPTY, text };
  local.drafts.set(key, draft);
  try {
    await writeDrafts(storage, local, { key });
  } catch (error) {
    if (local.drafts.get(key) === draft) local.drafts.delete(key);
    rethrowBake(error);
    throw new Refusal("Could not save the photo request. Try again.");
  }
}

/** A message that went out leaves its chat's draft empty, unless it was changed meanwhile. */
export async function sentDraft(
  storage: Storage,
  kind: string,
  id: string,
  sent: Pick<Saved, "text" | "pageId" | "pageTitle" | "paths" | "quotes">,
) {
  const local = await loaded(storage);
  const all = local.drafts;
  const key = chatKey(kind, id);
  const draft = all.get(key);
  if (!draft) return;
  const quotes = draft.quotes.filter(
    (quote) =>
      !sent.quotes.some(
        (sentQuote) => sentQuote.id === quote.id && sentQuote.comment === quote.comment,
      ),
  );
  const keptAttachments = draftAttachments(draft).filter(({ path }) => !sent.paths.includes(path));
  const sentAttachments = keptAttachments.length !== draft.paths.length;
  const sentBody = draft.text.trim() === sent.text;
  const sentPage = draft.pageId === sent.pageId && draft.pageTitle === sent.pageTitle;
  if (
    sentBody &&
    sentPage &&
    quotes.length === 0 &&
    keptAttachments.length === 0 &&
    draft.sharedRevision === 0
  ) {
    all.delete(key);
  } else if (sentBody || sentAttachments || quotes.length !== draft.quotes.length) {
    all.set(key, {
      ...draft,
      ...(sentBody ? { text: "", mentioned: [], mentionedNames: [] } : {}),
      ...(sentBody && sentPage ? { pageId: "", pageTitle: "" } : {}),
      paths: keptAttachments.map(({ path }) => path),
      names: keptAttachments.map(({ name }) => name),
      types: keptAttachments.map(({ type }) => type),
      quotes,
    });
  } else return;
  await saveDraftChanges(
    storage,
    local,
    key,
    draft.paths.filter((path) => isSharedAttachmentPath(path) && sent.paths.includes(path)),
  );
}

/** Signing out leaves no draft for whoever uses this device next. */
export async function forgetDrafts(storage: Storage, keepIncoming = false): Promise<void> {
  const local = await loaded(storage);
  const files = draftAttachmentPaths(local);
  local.drafts.clear();
  if (!keepIncoming) {
    files.push(...incomingAttachmentPaths(local));
    local.incoming = [];
    local.captureGeneration += 1;
  }
  try {
    await writeDrafts(storage, local, {
      clear: true,
      shares: !keepIncoming,
      removed: files,
      retry: true,
    });
  } catch (error) {
    rethrowBake(error);
    console.warn("Could not clear saved drafts.");
  }
}

export async function incomingShare(storage: Storage): Promise<Incoming> {
  return (await loaded(storage)).incoming[0] ?? NO_INCOMING;
}

export async function beginShareCapture(storage: Storage, nativeId: string) {
  const local = await loaded(storage);
  const generation = local.captureGeneration;
  return {
    alreadyCaptured: nativeId !== "" && local.lastNativeShare === nativeId,
    stillCurrent: () => local.captureGeneration === generation,
  };
}

export async function saveIncomingShare(
  storage: Storage,
  share: Incoming | null,
  nativeId: string,
  stillCurrent: () => boolean,
): Promise<boolean> {
  const local = await loaded(storage);
  const current = stillCurrent();
  const accepted = current ? share : null;
  if (!accepted && !nativeId) return current;
  const queue = local.incoming;
  const previousId = local.lastNativeShare;
  if (accepted) queue.push(accepted);
  // A sign-out retires an in-flight share as well as the already queued ones.
  if (nativeId) local.lastNativeShare = nativeId;
  try {
    await writeDrafts(storage, local, { shares: true });
  } catch (error) {
    if (local.incoming === queue && accepted) {
      const at = queue.indexOf(accepted);
      if (at >= 0) queue.splice(at, 1);
    }
    if (local.lastNativeShare === nativeId) local.lastNativeShare = previousId;
    throw error;
  }
  return current;
}

export async function discardIncomingShare(storage: Storage, id: string): Promise<void> {
  const local = await loaded(storage);
  const queue = local.incoming;
  const incoming = queue[0];
  if (!incoming || incoming.id !== id) return;
  queue.shift();
  try {
    await writeDrafts(storage, local, { shares: true });
  } catch (error) {
    if (local.incoming === queue) queue.unshift(incoming);
    throw error;
  }
  await releaseSharedAttachments(
    storage,
    incoming.files.map(({ path }) => path),
  );
}

export async function addShareToDraft(
  storage: Storage,
  kind: string,
  id: string,
  shareId: string,
  stillSignedIn: () => boolean,
): Promise<void> {
  const local = await loaded(storage);
  if (!stillSignedIn()) throw new Refusal("Sign in again before sharing.");
  const incoming = local.incoming[0];
  if (!incoming || incoming.id !== shareId)
    throw new Refusal("The shared item changed. Choose a chat again.");
  const key = chatKey(kind, id);
  const previous = local.drafts.get(key);
  const saved = previous ?? EMPTY;
  const combined = incoming.text
    ? [saved.text.trimEnd(), incoming.text].filter(Boolean).join("\n\n")
    : saved.text;
  if (!messageTextFits(combined))
    throw new Refusal("The share and the existing draft exceed the message limit.");
  if (saved.paths.length + incoming.files.length > ATTACHMENT_MAX_COUNT)
    throw new Refusal(`This chat draft can hold up to ${ATTACHMENT_MAX_COUNT} attachments.`);
  const attached = attachmentLists(incoming.files);
  const appended = {
    ...saved,
    text: combined,
    paths: [...saved.paths, ...attached.paths],
    names: [...saved.names, ...attached.names],
    types: [...saved.types, ...attached.types],
    sharedRevision: saved.sharedRevision + 1,
  };
  local.drafts.set(key, appended);
  local.incoming.shift();
  try {
    await writeDrafts(storage, local, { key, shares: true });
  } catch (error) {
    if (local.drafts.get(key) === appended) {
      if (previous) local.drafts.set(key, previous);
      else local.drafts.delete(key);
    }
    if (stillSignedIn()) local.incoming.unshift(incoming);
    throw error;
  }
}

// The server lists a side chat only after its first send. Until then the saved draft
// carries its own return path, scoped to the parent thread and bot.
export async function draftSideChats(storage: Storage, botId: string, parent: string) {
  const local = await loaded(storage);
  return [...local.drafts].flatMap(([key, { side }]) =>
    side && side.parent === parent && key === chatKey(`side:${side.id}`, botId)
      ? [{ id: side.id, messageId: side.anchor, question: "Draft" }]
      : [],
  );
}

export const draftSources: Pick<Sources, "composerDraft" | "keepDraft"> = {
  // `visit` counts the chats the composer has shown, so each opening reads the draft afresh.
  composerDraft: async ([kind, id, visit, multipleWindows], store, storage) => {
    const alreadyLoaded = drafts !== null;
    const local = await loaded(storage);
    const key = chatKey(kind, id);
    if (multipleWindows && alreadyLoaded && id) {
      const token = store.get(KEPT.token);
      const base = serverBase(store);
      const previous = local.drafts.get(key);
      if (token) {
        const stored = await bestEffort(
          "read the draft saved in another window",
          readDrafts(storage, false),
        );
        if (
          stored &&
          store.get(KEPT.token) === token &&
          serverBase(store) === base &&
          local.drafts.get(key) === previous &&
          !unwritten.some((edit) => edit.clear || edit.key === key)
        ) {
          const saved = stored.drafts.get(key);
          const picked = draftAttachments(previous ?? EMPTY).filter(
            ({ path }) => !isSharedAttachmentPath(path),
          );
          if (saved || picked.length)
            local.drafts.set(key, {
              ...(saved ?? EMPTY),
              ...attachmentLists([...draftAttachments(saved ?? EMPTY), ...picked]),
            });
          else local.drafts.delete(key);
        }
      }
    }
    const { side: _side, ...draft } = local.drafts.get(key) ?? EMPTY;
    return { visit, ...draft };
  },

  keepDraft: (
    [
      kind,
      id,
      text,
      mentioned,
      mentionedNames,
      paths,
      names,
      types,
      pageId,
      pageTitle,
      quotes,
      sharedRevision,
      parent,
      anchor,
    ],
    _store,
    storage,
  ) =>
    reply(async () => {
      const local = await loaded(storage);
      const all = local.drafts;
      const key = chatKey(kind, id);
      const before = all.get(key) ?? EMPTY;
      if (before.sharedRevision !== sharedRevision) return;
      const savedPaths = before.paths.filter(isSharedAttachmentPath);
      if (text === "" && paths.length === 0 && quotes.length === 0 && sharedRevision === 0)
        all.delete(key);
      else
        all.set(key, {
          ...(parent && anchor && kind.startsWith("side:")
            ? { side: { parent, anchor, id: kind.slice(5) } }
            : {}),
          text,
          mentioned,
          mentionedNames,
          paths,
          names,
          types,
          pageId,
          pageTitle,
          quotes,
          sharedRevision,
        });
      if (
        before.text !== text ||
        before.mentioned.join("\n") !== mentioned.join("\n") ||
        before.pageId !== pageId ||
        before.pageTitle !== pageTitle ||
        savedPaths.join("\n") !== paths.filter(isSharedAttachmentPath).join("\n") ||
        !sameQuotes(before.quotes, quotes)
      )
        await saveDraftChanges(
          storage,
          local,
          key,
          savedPaths.filter((path) => !paths.includes(path)),
        );
    }),
};
