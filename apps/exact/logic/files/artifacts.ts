import type { RpcOutput } from "@rakazo/contracts";
import { withSandboxedArtifactCsp } from "@rakazo/core/page-viewer";
import type { ArtifactDateFilter, CalendarDay } from "@rakazo/core/thread-cards";
import {
  artifactPreviewKind,
  artifactTypeLabel,
  attachmentExtensionForMimeType,
  firstDayOfWeek,
  matchesArtifactDateFilter,
  matchesArtifactQuery,
} from "@rakazo/core/thread-cards";
import type { Result, Sources, Storage, Store } from "../../app.contract.d.ts";
import { ApiError, KEPT, reply, rethrowBake, rpc } from "../api/client.ts";
import { chatName } from "../inbox/inbox.ts";
import { isGone } from "../pages/pages.ts";
import { forgetMadeFiles, keepMadeBytes, keepMadeFile, toBytes } from "../thread/attachments.ts";
import { flattenLists } from "../thread/markdown-lists.ts";
import { splitTables } from "../thread/markdown-tables.ts";

type Summary = RpcOutput<"artifacts/listSpace">["items"][number];
type Item = Result<"artifactList">["items"][number];
type Shown = Result<"artifactShown">;

const PAGE_SIZE = 60;
/** How many pages, in all, searches and date filters read on their own while nothing read matches. */
const FILTER_PAGES = 5;
const TRANSFER_TIMEOUT_MS = 60_000;

/** The calendar day a moment falls on at the person's UTC offset, in minutes. */
function calendarDay(at: number, utcOffset: number): CalendarDay {
  const local = new Date(at + utcOffset * 60_000);
  return {
    year: local.getUTCFullYear(),
    month: local.getUTCMonth(),
    date: local.getUTCDate(),
    weekday: local.getUTCDay(),
  };
}

const DATE_FILTERS: readonly string[] = ["all", "today", "week", "month"];

function item(file: Summary): Item {
  const preview = artifactPreviewKind(file.mimeType);
  return {
    id: file.id,
    name: file.name,
    description: file.description ?? "",
    type: artifactTypeLabel(file.mimeType),
    media: preview === "image" || preview === "video",
    version: file.version,
    versions: file.versionCount,
    bot: file.botId ? chatName(file.botId) : "",
    at: Date.parse(file.createdAt),
  };
}

/**
 * The pages read for one Space, bot and source, so typing a search or changing the date filter
 * reads nothing again. A new signal, or another Space, bot or source, starts over. `asked` is how
 * many pages the screen last asked for: each one more is a page past those read, which a search
 * may already have read ahead. `ahead` counts the pages filters read ahead, up to FILTER_PAGES.
 */
let listed: {
  key: string;
  revision: number;
  files: Summary[];
  cursor: string | null;
  pages: number;
  asked: number;
  ahead: number;
} | null = null;
/** Moves at sign-out and on a delete, so a list read that started before either is not kept. */
let generation = 0;

async function readPage(store: Store, botId: string, madeBy: string, cursor: string | null) {
  return rpc(store, "artifacts/listSpace", {
    ...(botId ? { botId } : {}),
    madeByBots: madeBy === "bots",
    ...(cursor ? { cursor } : {}),
    limit: PAGE_SIZE,
  });
}

/** Versions already brought onto this device, by cache key, so reopening one reads nothing again. */
const shownFiles = new Map<string, Omit<Shown, "versions" | "versionId" | "read" | "gone">>();

const GONE: Shown = {
  read: true,
  gone: true,
  problem: "",
  versionId: "",
  name: "",
  savedName: "",
  description: "",
  preview: "",
  file: "",
  frame: "",
  text: "",
  parts: [],
  versions: [],
};

async function storedFile(storage: Storage, path: string): Promise<boolean> {
  if (!path) return false;
  try {
    await storage.fs.stat(path);
    return true;
  } catch (error) {
    rethrowBake(error);
    return false;
  }
}

/** Where a version's copies are kept, under one prefix per file so a delete can clear them all. */
function cacheKey(artifactId: string, versionId: string): string {
  return `artifact-${artifactId}-${versionId}`;
}

async function forgetCopies(storage: Storage, prefix: string): Promise<void> {
  try {
    await forgetMadeFiles(storage, prefix);
  } catch (error) {
    rethrowBake(error);
    console.warn("Could not clear an artifact's copies.", error);
  }
}

/** One version brought onto this device and readied to draw, or the one already kept. */
async function showVersion(store: Store, storage: Storage, artifactId: string, versionId: string) {
  const key = cacheKey(artifactId, versionId);
  const kept = shownFiles.get(key);
  if (kept && (await storedFile(storage, kept.file))) return kept;
  const reading = generation;
  const artifact = await rpc(
    store,
    "artifacts/getById",
    { artifactId: versionId },
    { timeout: TRANSFER_TIMEOUT_MS },
  );
  const bytes = toBytes(artifact.contentBase64);
  const preview = artifactPreviewKind(artifact.mimeType);
  const text =
    preview === "markdown" || preview === "text" || preview === "html"
      ? new TextDecoder("utf-8").decode(bytes)
      : "";
  // Named for its type, so it is shown as what it was labelled whatever name it came with.
  const extension = attachmentExtensionForMimeType(artifact.mimeType);
  const name =
    extension && !artifact.name.toLowerCase().endsWith(extension)
      ? `${artifact.name}${extension}`
      : artifact.name;
  const file = await keepMadeBytes(storage, key, name, async () => bytes);
  const frame =
    preview === "html" && file
      ? await keepMadeFile(storage, `${key}-frame`, "preview.html", async () =>
          withSandboxedArtifactCsp(text),
        )
      : "";
  const shown = {
    problem: "",
    name: artifact.name,
    savedName: name,
    description: artifact.description ?? "",
    preview,
    file,
    frame,
    text: preview === "html" ? "" : text,
    parts:
      preview === "markdown"
        ? splitTables(text).map((part) =>
            "text" in part
              ? { text: flattenLists(part.text), table: [] }
              : { text: "", table: part.table.map((cells) => ({ cells })) },
          )
        : [],
  };
  // A sign-out or a delete while the file was read or written: its copies are not kept.
  if (reading !== generation) {
    await forgetCopies(storage, key);
    return { ...shown, file: "", frame: "" };
  }
  if (file) shownFiles.set(key, shown);
  return shown;
}

/** The language saved on the account, which sets the day a week starts on. */
let accountLocale: Promise<string> | null = null;

function accountLanguage(store: Store): Promise<string> {
  accountLocale ??= rpc(store, "me", {}, { space: null }).then(
    (me) => me.locale ?? "en",
    (error: unknown) => {
      accountLocale = null;
      rethrowBake(error);
      console.warn("Could not read the account's language; using the device's.", error);
      return globalThis.navigator?.language ?? "en";
    },
  );
  return accountLocale;
}

/** Keeps the week start in step when the account's language changes here. */
export function noteAccountLocale(locale: string | null | undefined): void {
  accountLocale = Promise.resolve(locale ?? "en");
}

export function forgetArtifacts(): void {
  accountLocale = null;
  generation += 1;
  listed = null;
  shownFiles.clear();
}

export const artifactSources: Pick<Sources, "artifactList" | "artifactShown" | "removeArtifact"> = {
  // The files the filters leave of every page read so far, reading on while a filter leaves none.
  artifactList: async ([botId, madeBy, query, when, utcOffset, _names, pages, revision], store) => {
    const reading = generation;
    const key = `${store.get(KEPT.space) ?? ""}\n${botId}\n${madeBy}`;
    const kept = listed && listed.key === key && listed.revision === revision ? listed : null;
    const wanted = kept ? kept.pages + Math.max(0, pages - kept.asked) : pages;
    let read = {
      ...(kept ?? {
        key,
        revision,
        files: [] as Summary[],
        cursor: null as string | null,
        pages: 0,
        ahead: 0,
      }),
      asked: pages,
    };
    const filter = (DATE_FILTERS.includes(when) ? when : "all") as ArtifactDateFilter;
    const today = calendarDay(Date.now(), utcOffset);
    const weekStartsOn = filter === "week" ? firstDayOfWeek(await accountLanguage(store)) : 0;
    const shows = (file: Summary) =>
      matchesArtifactQuery(file, query) &&
      matchesArtifactDateFilter(
        calendarDay(Date.parse(file.createdAt), utcOffset),
        today,
        filter,
        weekStartsOn,
      );
    while (
      read.pages === 0 ||
      (read.cursor &&
        (read.pages < wanted || (!read.files.some(shows) && read.ahead < FILTER_PAGES)))
    ) {
      const ahead = read.pages >= wanted ? 1 : 0;
      const page = await readPage(store, botId, madeBy, read.cursor);
      read = {
        ...read,
        files: [...read.files, ...page.items],
        cursor: page.nextCursor,
        pages: read.pages + 1,
        ahead: read.ahead + ahead,
      };
    }
    if (reading === generation) listed = read;
    return { items: read.files.filter(shows).map(item), more: read.cursor !== null };
  },

  // A file's versions, newest first, and the one picked brought onto this device to show.
  artifactShown: async ([artifactId, versionId], store, storage) => {
    let versions: RpcOutput<"artifacts/listVersions">;
    try {
      versions = await rpc(store, "artifacts/listVersions", { familyId: artifactId });
    } catch (error) {
      if (isGone(error)) return GONE;
      throw error;
    }
    const selected =
      versions.find((version) => version.id === versionId)?.id ?? versions[0]?.id ?? artifactId;
    const choices = versions.map((version) => ({
      id: version.id,
      version: version.version,
      at: Date.parse(version.createdAt),
    }));
    try {
      const shown = await showVersion(store, storage, artifactId, selected);
      return { read: true, gone: false, versionId: selected, versions: choices, ...shown };
    } catch (error) {
      if (isGone(error)) return GONE;
      rethrowBake(error);
      return {
        ...GONE,
        gone: false,
        name: versions.find((version) => version.id === selected)?.name ?? "",
        problem:
          error instanceof ApiError && error.code === "UNREACHABLE"
            ? "Can’t reach the server."
            : "Could not load this artifact.",
        versionId: selected,
        versions: choices,
      };
    }
  },

  // A file another device deleted first is the outcome asked for.
  removeArtifact: ([artifactId], store, storage) =>
    reply(async () => {
      try {
        await rpc(store, "artifacts/remove", { artifactId });
      } catch (error) {
        if (!(error instanceof ApiError && error.code === "NOT_FOUND")) throw error;
      }
      generation += 1;
      const prefix = cacheKey(artifactId, "");
      for (const key of shownFiles.keys()) if (key.startsWith(prefix)) shownFiles.delete(key);
      await forgetCopies(storage, prefix);
      if (listed) {
        listed = { ...listed, files: listed.files.filter((file) => file.id !== artifactId) };
      }
    }),
};
