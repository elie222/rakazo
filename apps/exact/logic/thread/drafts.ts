import {
  MAX_REPLY_QUOTES,
  REPLY_QUOTE_COMMENT_MAX_LENGTH,
  truncateReplyQuote,
} from "@rakazo/contracts";
import type { Result, Sources, Storage } from "../../app.contract.d.ts";
import { reply, rethrowBake } from "../api/client.ts";

type Draft = Result<"composerDraft">;
type Saved = Omit<Draft, "visit">;

/**
 * Where unsent words and the bots they picked wait, one per chat, across launches. Attached files
 * stay only in memory, as on the other clients: a picked copy is scratch the system may clear.
 */
export const DRAFTS_FILE = "app:/data/composer-drafts.json";

const EMPTY: Saved = {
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

let drafts: Promise<Map<string, Saved>> | null = null;
let writing: Promise<void> | null = null;
let unwritten = false;

const chatKey = (kind: string, id: string) => `${kind}:${id}`;

async function readDrafts(storage: Storage): Promise<Map<string, Saved>> {
  try {
    const record = JSON.parse(new TextDecoder().decode(await storage.fs.readFile(DRAFTS_FILE)));
    if (record?.version !== 1 || typeof record.drafts !== "object") return new Map();
    return new Map(
      Object.entries(record.drafts as Record<string, Partial<Saved>>).flatMap(([key, saved]) =>
        typeof saved?.text === "string"
          ? [
              [
                key,
                {
                  ...EMPTY,
                  text: saved.text,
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
  } catch (error) {
    rethrowBake(error);
    if ((error as { code?: string } | null)?.code !== "ENOENT")
      console.warn("Could not read saved drafts.");
    return new Map();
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

function loaded(storage: Storage): Promise<Map<string, Saved>> {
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
function writeSoon(storage: Storage, all: Map<string, Saved>): void {
  unwritten = true;
  if (writing) return;
  writing = (async () => {
    while (unwritten) {
      unwritten = false;
      const kept = Object.fromEntries(
        [...all]
          .filter(([, saved]) => saved.text !== "" || saved.quotes.length > 0)
          .map(([key, { text, mentioned, mentionedNames, pageId, pageTitle, quotes }]) => [
            key,
            {
              text,
              mentioned,
              mentionedNames,
              ...(pageId ? { pageId, pageTitle } : {}),
              ...(quotes.length ? { quotes } : {}),
            },
          ]),
      );
      await storage.fs.atomicWriteFile(
        DRAFTS_FILE,
        new TextEncoder().encode(JSON.stringify({ version: 1, drafts: kept })),
      );
    }
  })()
    .catch((error) => {
      rethrowBake(error);
      console.warn("Could not save drafts.");
    })
    .finally(() => {
      writing = null;
    });
}

/** A message that went out leaves its chat's draft empty, unless it was changed meanwhile. */
export async function sentDraft(
  storage: Storage,
  kind: string,
  id: string,
  sent: Pick<Saved, "text" | "pageId" | "pageTitle" | "paths" | "quotes">,
) {
  const all = await loaded(storage);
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
  if (sentBody && sentPage && quotes.length === 0 && keptAttachments.length === 0) all.delete(key);
  else if (sentBody || sentAttachments || quotes.length !== draft.quotes.length) {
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
  writeSoon(storage, all);
}

/** Signing out leaves no draft for whoever uses this device next. */
export async function forgetDrafts(storage: Storage): Promise<void> {
  drafts = Promise.resolve(new Map());
  unwritten = false;
  await writing;
  try {
    await storage.fs.rm(DRAFTS_FILE);
  } catch (error) {
    rethrowBake(error);
    if ((error as { code?: string } | null)?.code !== "ENOENT")
      console.warn("Could not clear saved drafts.");
  }
}

export const draftSources: Pick<Sources, "composerDraft" | "keepDraft"> = {
  // `visit` counts the chats the composer has shown, so each opening reads the draft afresh.
  composerDraft: async ([kind, id, visit], _store, storage) => ({
    visit,
    ...((await loaded(storage)).get(chatKey(kind, id)) ?? EMPTY),
  }),

  keepDraft: (
    [kind, id, text, mentioned, mentionedNames, paths, names, types, pageId, pageTitle, quotes],
    _store,
    storage,
  ) =>
    reply(async () => {
      const all = await loaded(storage);
      const key = chatKey(kind, id);
      const before = all.get(key) ?? EMPTY;
      if (text === "" && paths.length === 0 && quotes.length === 0) all.delete(key);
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
        });
      // Attached files live in memory.
      if (
        before.text !== text ||
        before.mentioned.join("\n") !== mentioned.join("\n") ||
        before.pageId !== pageId ||
        before.pageTitle !== pageTitle ||
        !sameQuotes(before.quotes, quotes)
      )
        writeSoon(storage, all);
    }),
};
