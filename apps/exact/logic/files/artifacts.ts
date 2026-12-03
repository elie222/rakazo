import type { RpcOutput } from "@rakazo/contracts";
import { withSandboxedArtifactCsp } from "@rakazo/core/page-viewer";
import { artifactPreviewKind, artifactTypeLabel } from "@rakazo/core/thread-cards";
import type { Result, Sources, Storage, Store } from "../../app.contract.d.ts";
import { ApiError, reply, rethrowBake, rpc } from "../api/client.ts";
import { chatName } from "../inbox/inbox.ts";
import { keepMadeBytes, keepMadeFile, toBytes } from "../thread/attachments.ts";
import { flattenLists } from "../thread/markdown-lists.ts";
import { splitTables } from "../thread/markdown-tables.ts";

type Summary = RpcOutput<"artifacts/listSpace">["items"][number];
type Item = Result<"artifactList">["items"][number];
type Shown = Result<"artifactShown">;

const PAGE_SIZE = 60;
/** How many more pages a search or date filter reads on its own while nothing read so far matches. */
const FILTER_PAGES = 5;
const DAY_MS = 86_400_000;
const TRANSFER_TIMEOUT_MS = 60_000;

/** Lowercased for a search, normalized again since lowercasing can make new composed sequences. */
function searchKey(value: string): string {
  return value.normalize("NFC").toLowerCase().normalize("NFC");
}

function matchesQuery(file: Summary, query: string): boolean {
  const needle = searchKey(query.trim());
  if (!needle) return true;
  return (
    searchKey(file.name).includes(needle) || searchKey(file.description ?? "").includes(needle)
  );
}

/**
 * Whether a file was made in the calendar span a filter names, on the person's clock: today, this
 * week (from Sunday) or this month.
 */
function matchesWhen(createdAt: string, when: string, now: number, utcOffset: number): boolean {
  if (when !== "today" && when !== "week" && when !== "month") return true;
  const local = (at: number) => new Date(at + utcOffset * 60_000);
  const made = local(Date.parse(createdAt));
  const today = local(now);
  const day = (date: Date) => Math.floor(date.getTime() / DAY_MS);
  if (when === "today") return day(made) === day(today);
  if (when === "week") return day(made) >= day(today) - today.getUTCDay();
  return (
    made.getUTCFullYear() === today.getUTCFullYear() && made.getUTCMonth() === today.getUTCMonth()
  );
}

function item(file: Summary): Item {
  return {
    id: file.id,
    name: file.name,
    description: file.description ?? "",
    type: artifactTypeLabel(file.mimeType),
    version: file.version,
    versions: file.versionCount,
    bot: file.botId ? chatName(file.botId) : "",
    at: Date.parse(file.createdAt),
  };
}

/**
 * The pages read for one bot and source, so typing a search or changing the date filter reads
 * nothing again. A new signal, or another bot or source, starts over.
 */
let listed: {
  key: string;
  revision: number;
  files: Summary[];
  cursor: string | null;
  pages: number;
} | null = null;

async function readPage(store: Store, botId: string, madeBy: string, cursor: string | null) {
  return rpc(store, "artifacts/listSpace", {
    ...(botId ? { botId } : {}),
    madeByBots: madeBy === "bots",
    ...(cursor ? { cursor } : {}),
    limit: PAGE_SIZE,
  });
}

/** A file in the list's pages and the one a version picker shows, kept apart from what changes. */
const shownFiles = new Map<string, Omit<Shown, "versions" | "versionId" | "read" | "gone">>();

function isGone(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    (error.code === "NOT_FOUND" || error.status === 403 || error.status === 401)
  );
}

const GONE: Shown = {
  read: true,
  gone: true,
  problem: "",
  versionId: "",
  name: "",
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

/** One version brought onto this device and readied to draw, or the one already kept. */
async function showVersion(store: Store, storage: Storage, versionId: string) {
  const kept = shownFiles.get(versionId);
  if (kept && (await storedFile(storage, kept.file))) return kept;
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
  const file = await keepMadeBytes(
    storage,
    `artifact-${versionId}`,
    artifact.name,
    async () => bytes,
  );
  const frame =
    preview === "html" && file
      ? await keepMadeFile(storage, `artifact-${versionId}-frame`, "preview.html", async () =>
          withSandboxedArtifactCsp(text),
        )
      : "";
  const shown = {
    problem: "",
    name: artifact.name,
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
  if (file) shownFiles.set(versionId, shown);
  return shown;
}

export function forgetArtifacts(): void {
  listed = null;
  shownFiles.clear();
}

export const artifactSources: Pick<Sources, "artifactList" | "artifactShown" | "removeArtifact"> = {
  // The files the filters leave of every page read so far, reading on while a filter leaves none.
  artifactList: async ([botId, madeBy, query, when, utcOffset, pages, revision], store) => {
    const key = `${botId}\n${madeBy}`;
    let read =
      listed && listed.key === key && listed.revision === revision
        ? listed
        : { key, revision, files: [] as Summary[], cursor: null as string | null, pages: 0 };
    const wanted = listed?.key === key ? Math.max(pages, listed.pages) : pages;
    const now = Date.now();
    const shows = (file: Summary) =>
      matchesQuery(file, query) && matchesWhen(file.createdAt, when, now, utcOffset);
    let extra = 0;
    while (
      read.pages === 0 ||
      (read.cursor && (read.pages < wanted || (!read.files.some(shows) && extra < FILTER_PAGES)))
    ) {
      if (read.pages >= wanted) extra += 1;
      const page = await readPage(store, botId, madeBy, read.cursor);
      read = {
        ...read,
        files: [...read.files, ...page.items],
        cursor: page.nextCursor,
        pages: read.pages + 1,
      };
    }
    listed = read;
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
      const shown = await showVersion(store, storage, selected);
      return { read: true, gone: false, versionId: selected, versions: choices, ...shown };
    } catch (error) {
      if (isGone(error)) return GONE;
      rethrowBake(error);
      return {
        ...GONE,
        gone: false,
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
  removeArtifact: ([artifactId], store) =>
    reply(async () => {
      try {
        await rpc(store, "artifacts/remove", { artifactId });
      } catch (error) {
        if (!isGone(error)) throw error;
      }
      if (listed) {
        listed = { ...listed, files: listed.files.filter((file) => file.id !== artifactId) };
      }
    }),
};
