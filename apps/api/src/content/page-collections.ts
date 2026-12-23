import { createHash } from "node:crypto";
import type {
  PageCollectionBinding,
  PageCollectionChange,
  PageCollectionOperation,
  PageCollectionRead,
  PageCollectionWrite,
  PageRecord,
  ReadPageCollectionInput,
  WritePageCollectionInput,
} from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { CollectionPageRecord, PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  archiveCollectionRecord,
  IsolationError,
  isOwnerRole,
  isUniqueViolation,
  readCollectionPage,
  readCollectionPageRecord,
  requireVisibleCollection,
  runAsSystem,
  saveCollectionRecord,
} from "@rakazo/db";
import { windowCounter } from "../http/window-counter.js";
import { readPageReview } from "./page-collaboration.js";
import type { PageCollectionBindings } from "./page-collection-sharing.js";
import {
  OUTSIDE_SHARING_REFUSAL,
  pageBindings,
  pageOwnerActor,
  pageOwnerRole,
} from "./page-collection-sharing.js";

type Viewer = { userId: string; spaceId: string };

/** Per person and page. A page reads a long list in several batches, again after each change. */
const READS_PER_MINUTE = 600;
const WRITES_PER_MINUTE = 120;
const MINUTE_MS = 60_000;

/** A page's connected list as one reader may use it, always from the page's current version. */
async function connected(
  prisma: PrismaClient,
  viewer: Viewer,
  { pageId, sourceId }: { pageId: string; sourceId: string },
) {
  const { page, source, canEdit, inSpace, role } = await readPageReview(
    prisma,
    viewer,
    pageId,
    async (tx, { page, owner, grant }) => ({
      page,
      source: await tx.pageVersion.findUnique({
        where: { pageId_version: { pageId, version: page.currentVersion } },
        select: { source: true },
      }),
      canEdit: owner || grant?.canEdit === true,
      inSpace:
        owner ||
        (await tx.spaceMember.count({
          where: { spaceId: page.spaceId, userId: viewer.userId },
        })) > 0,
      role: await pageOwnerRole(tx, page),
    }),
  );
  const bindings = source ? pageBindings(source.source) : {};
  const binding = Object.hasOwn(bindings, sourceId) ? bindings[sourceId] : undefined;
  if (!binding || role === null) throw new IsolationError();
  const actor = pageOwnerActor(page);
  const collection = await requireVisibleCollection(prisma, actor, binding.collection);
  if (!inSpace && collection.memberUserId === null && !isOwnerRole(role))
    throw new ClientError("FORBIDDEN", OUTSIDE_SHARING_REFUSAL);
  const writable = canEdit && !(actor.privateWritesOnly && collection.memberUserId === null);
  const can: PageCollectionOperation[] = writable ? (binding.allow ?? []) : [];
  return { actor: { ...actor, authorUserId: viewer.userId }, binding, bindings, can };
}

function shownRecord(record: CollectionPageRecord, fields: readonly { id: string }[]): PageRecord {
  return {
    ...record,
    values: Object.fromEntries(
      fields.flatMap(({ id }) =>
        Object.hasOwn(record.values, id) ? [[id, record.values[id]]] : [],
      ),
    ),
  };
}

/** The fields a page sees, with a link naming the page's own source for the list it leads to. */
function shownFields(
  fields: Awaited<ReturnType<typeof readCollectionPage>>["fields"],
  binding: PageCollectionBinding,
  bindings: PageCollectionBindings,
): PageCollectionRead["fields"] {
  return fields
    .filter((field) => !binding.fields || binding.fields.includes(field.id))
    .map(({ targetCollectionId, ...field }) => {
      const source =
        targetCollectionId &&
        Object.keys(bindings).find((id) => bindings[id]!.collection === targetCollectionId);
      return source ? { ...field, source } : field;
    });
}

type Deps = { prisma: PrismaClient; events: ThreadEvents };

function createPageCollections({ prisma, events }: Deps) {
  const reads = windowCounter(MINUTE_MS);
  const writes = windowCounter(MINUTE_MS);
  const limit = (count: typeof reads, max: number, viewer: Viewer, pageId: string) => {
    if (count(`${viewer.userId}:${pageId}`) > max)
      throw new ClientError("TOO_MANY_REQUESTS", "Too many requests. Try again soon.");
  };

  return {
    async read(viewer: Viewer, input: ReadPageCollectionInput): Promise<PageCollectionRead> {
      limit(reads, READS_PER_MINUTE, viewer, input.pageId);
      return runAsSystem("read a list through a page shared with this reader", async () => {
        const { actor, binding, bindings, can } = await connected(prisma, viewer, input);
        const page = await readCollectionPage(prisma, actor, binding.collection, input.cursor);
        const fields = shownFields(page.fields, binding, bindings);
        return {
          name: page.name,
          fields,
          records: page.records.map((record) => shownRecord(record, fields)),
          nextCursor: page.nextCursor,
          can,
        };
      });
    },

    async write(viewer: Viewer, input: WritePageCollectionInput): Promise<PageCollectionWrite> {
      limit(writes, WRITES_PER_MINUTE, viewer, input.pageId);
      return runAsSystem("change a list through a page shared with this reader", async () => {
        const { actor, binding, bindings, can } = await connected(prisma, viewer, input);
        const { change } = input;
        // Undoing a delete is part of being able to delete.
        if (!can.includes(change.kind === "restore" ? "delete" : change.kind))
          throw new ClientError("FORBIDDEN", "You can't make this change on this page");
        const collectionId = binding.collection;
        if (change.kind === "delete" || change.kind === "restore") {
          const archived = change.kind === "delete";
          await archiveCollectionRecord(
            prisma,
            actor,
            collectionId,
            change.recordId,
            archived,
            events,
          );
          if (archived) return { record: null };
        }
        const recordId =
          change.kind === "create" ? createdId(viewer, input, change) : change.recordId;
        const { fields } = await readCollectionPage(prisma, actor, collectionId);
        const shown = shownFields(fields, binding, bindings);
        if (change.kind === "create" || change.kind === "update") {
          for (const id of Object.keys(change.values)) {
            const field = shown.find((candidate) => candidate.id === id);
            if (!field) throw new ClientError("BAD_REQUEST", `This page has no field "${id}"`);
            // The page can only offer records of a list it also shows.
            if (field.type === "relation" && !field.source)
              throw new ClientError("BAD_REQUEST", `"${field.name}" can't be changed here`);
          }
          const { values } = change;
          try {
            await saveCollectionRecord(
              prisma,
              actor,
              { collectionId, values, ...(change.kind === "update" ? { recordId } : {}) },
              events,
              recordId,
            );
          } catch (error) {
            // A repeated create: the first one made the record.
            if (change.kind !== "create" || !isUniqueViolation(error)) throw error;
          }
        }
        const record = await readCollectionPageRecord(prisma, actor, collectionId, recordId);
        return { record: record && shownRecord(record, shown) };
      });
    },
  };
}

function createdId(
  viewer: Viewer,
  { pageId, sourceId }: WritePageCollectionInput,
  { clientNonce }: Extract<PageCollectionChange, { kind: "create" }>,
): string {
  return createHash("sha256")
    .update(JSON.stringify([pageId, sourceId, viewer.userId, clientNonce]))
    .digest("hex")
    .slice(0, 32);
}

const services = new WeakMap<object, ReturnType<typeof createPageCollections>>();

/** The one service of a server, so the web and the installed apps share its limits. */
export function pageCollections(deps: Deps) {
  let service = services.get(deps.prisma);
  if (!service) {
    service = createPageCollections(deps);
    services.set(deps.prisma, service);
  }
  return service;
}

/**
 * The signals of one open page's lists: content-free, once as it opens (changes may have been
 * missed before) and whenever a list in the page's Space may have changed, for as long as the
 * reader may open the page.
 */
export async function* followPageCollections(
  { prisma, events }: Deps,
  viewer: Viewer,
  pageId: string,
  signal: AbortSignal,
): AsyncGenerator<{ type: "tick" }> {
  const spaceOf = () => readPageReview(prisma, viewer, pageId, async (_, { page }) => page.spaceId);
  const spaceId = await spaceOf();
  yield { type: "tick" };
  if (!events.followSpaceChanges) return;
  for await (const kind of events.followSpaceChanges(spaceId, signal)) {
    if (kind !== "collections") continue;
    // Access can end while the page is open; the stream ends with it.
    await spaceOf();
    yield { type: "tick" };
  }
}
