import {
  MAX_REPLY_QUOTES,
  messageTextFits,
  REPLY_QUOTE_COMMENT_MAX_LENGTH,
  truncateReplyQuote,
} from "@rakazo/contracts";
import type { Result, Sources, Storage } from "../../app.contract.d.ts";
import { Refusal, reply, rethrowBake } from "../api/client.ts";

type Draft = Result<"composerDraft">;
type Saved = Omit<Draft, "visit">;

/**
 * Where unsent words and the bots they picked wait, one per chat, across launches. Attached files
 * stay only in memory, as on the other clients: a picked copy is scratch the system may clear.
 */
export const DRAFTS_FILE = "app:/data/composer-drafts.json";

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

type Incoming = { id: string; text: string };
const NO_INCOMING: Incoming = { id: "", text: "" };

type DraftStore = {
  drafts: Map<string, Saved>;
  incoming: Incoming[];
};

const emptyStore = (): DraftStore => ({ drafts: new Map(), incoming: [] });
let drafts: Promise<DraftStore> | null = null;
let writing: Promise<void> | null = null;
let unwritten = false;

const chatKey = (kind: string, id: string) => `${kind}:${id}`;

async function readDrafts(storage: Storage): Promise<DraftStore> {
  try {
    const record = JSON.parse(new TextDecoder().decode(await storage.fs.readFile(DRAFTS_FILE)));
    if (record?.version !== 1 || typeof record.drafts !== "object" || !record.drafts)
      return emptyStore();
    const drafts = new Map(
      Object.entries(record.drafts as Record<string, Partial<Saved>>).flatMap(([key, saved]) =>
        typeof saved?.text === "string"
          ? [
              [
                key,
                {
                  ...EMPTY,
                  text: saved.text,
                  sharedRevision:
                    typeof saved.sharedRevision === "number" &&
                    Number.isSafeInteger(saved.sharedRevision) &&
                    saved.sharedRevision >= 0
                      ? saved.sharedRevision
                      : 0,
                  ...pickedOf(saved),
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
    return {
      drafts,
      incoming: incoming.flatMap((value) => {
        if (!value || typeof value !== "object") return [];
        const { id, text } = value as { id?: unknown; text?: unknown };
        return typeof id === "string" && id && typeof text === "string" ? [{ id, text }] : [];
      }),
    };
  } catch (error) {
    rethrowBake(error);
    if ((error as { code?: string } | null)?.code !== "ENOENT")
      console.warn("Could not read saved drafts.");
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

/** One write at a time, each holding every draft as it is then, so the last change always lands. */
function writeDrafts(storage: Storage, local: DraftStore): Promise<void> {
  unwritten = true;
  if (writing) return writing;
  writing = (async () => {
    while (unwritten) {
      unwritten = false;
      const kept = Object.fromEntries(
        [...local.drafts]
          .filter(
            ([, saved]) => saved.text !== "" || saved.quotes.length > 0 || saved.sharedRevision > 0,
          )
          .map(
            ([
              key,
              { text, mentioned, mentionedNames, pageId, pageTitle, quotes, sharedRevision },
            ]) => [
              key,
              {
                text,
                mentioned,
                mentionedNames,
                sharedRevision,
                ...(pageId ? { pageId, pageTitle } : {}),
                ...(quotes.length ? { quotes } : {}),
              },
            ],
          ),
      );
      await storage.fs.atomicWriteFile(
        DRAFTS_FILE,
        new TextEncoder().encode(
          JSON.stringify({ version: 1, drafts: kept, incoming: local.incoming }),
        ),
      );
    }
  })().finally(() => {
    writing = null;
  });
  return writing;
}

function writeSoon(storage: Storage, local: DraftStore): void {
  writeDrafts(storage, local).catch((error) => {
    rethrowBake(error);
    console.warn("Could not save drafts.");
  });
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
  const keptAttachments = draft.paths
    .map((path, index) => ({
      path,
      name: draft.names[index] ?? "",
      type: draft.types[index] ?? "",
    }))
    .filter(({ path }) => !sent.paths.includes(path));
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
  writeSoon(storage, local);
}

/** Signing out leaves no draft for whoever uses this device next. */
export async function forgetDrafts(storage: Storage, keepIncoming = false): Promise<void> {
  const local = await loaded(storage);
  local.drafts.clear();
  if (!keepIncoming) local.incoming = [];
  try {
    await writeDrafts(storage, local);
  } catch (error) {
    rethrowBake(error);
    console.warn("Could not clear saved drafts.");
  }
}

export async function incomingShare(storage: Storage): Promise<Incoming> {
  return (await loaded(storage)).incoming[0] ?? NO_INCOMING;
}

export async function saveIncomingShare(storage: Storage, share: Incoming): Promise<void> {
  const local = await loaded(storage);
  local.incoming.push(share);
  await writeDrafts(storage, local);
}

export async function discardIncomingShare(storage: Storage, id: string): Promise<void> {
  const local = await loaded(storage);
  const queue = local.incoming;
  const incoming = queue[0];
  if (!incoming || incoming.id !== id) return;
  queue.shift();
  try {
    await writeDrafts(storage, local);
  } catch (error) {
    if (local.incoming === queue) queue.unshift(incoming);
    throw error;
  }
}

export async function addSharedText(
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
  const combined = [saved.text.trimEnd(), incoming.text].filter(Boolean).join("\n\n");
  if (!messageTextFits(combined))
    throw new Refusal("The share and the existing draft exceed the message limit.");
  const appended = { ...saved, text: combined, sharedRevision: saved.sharedRevision + 1 };
  local.drafts.set(key, appended);
  local.incoming.shift();
  try {
    await writeDrafts(storage, local);
  } catch (error) {
    if (local.drafts.get(key) === appended) {
      if (previous) local.drafts.set(key, previous);
      else local.drafts.delete(key);
    }
    if (stillSignedIn()) local.incoming.unshift(incoming);
    throw error;
  }
}

export const draftSources: Pick<Sources, "composerDraft" | "keepDraft"> = {
  // `visit` counts the chats the composer has shown, so each opening reads the draft afresh.
  composerDraft: async ([kind, id, visit], _store, storage) => ({
    visit,
    ...((await loaded(storage)).drafts.get(chatKey(kind, id)) ?? EMPTY),
  }),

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
      if (text === "" && paths.length === 0 && quotes.length === 0 && sharedRevision === 0)
        all.delete(key);
      else
        all.set(key, {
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
      // Attached files live in memory.
      if (
        before.text !== text ||
        before.mentioned.join("\n") !== mentioned.join("\n") ||
        before.pageId !== pageId ||
        before.pageTitle !== pageTitle ||
        !sameQuotes(before.quotes, quotes)
      )
        writeSoon(storage, local);
    }),
};
