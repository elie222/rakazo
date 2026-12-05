import type { MemoryDocument } from "@rakazo/contracts";
import {
  isDeletableMemoryDocument,
  isEmptyBotMemory,
  omittedMemoryKilobytes,
} from "@rakazo/contracts/bot-memory";
import type { Result, Sources, Store } from "../../app.contract.d.ts";
import { ApiError, reply, rpc } from "../api/client.ts";

const NO_NOTE: Result<"memoryNote"> = {
  read: false,
  found: false,
  id: "",
  path: "",
  content: "",
  revision: 0,
  deletable: false,
};

/** The Space a settings screen shows; "" is the one the app is in. */
function inSpace(spaceId: string) {
  return spaceId ? { space: spaceId } : {};
}

/** A bot's notes when `botId` names one, otherwise the notes every bot in the Space shares. */
function notes(store: Store, spaceId: string, botId: string): Promise<MemoryDocument[]> {
  return rpc(
    store,
    "memory/list",
    botId ? { botId, scope: "bot" } : { scope: "user" },
    inSpace(spaceId),
  );
}

function code(error: unknown): string {
  return error instanceof ApiError ? error.code : "";
}

export const memorySources: Pick<
  Sources,
  "memoryNotes" | "memoryNote" | "botMemoryBudget" | "saveNote" | "removeNote"
> = {
  // A bot's list leaves out the heading it was created with, until it has learned something.
  memoryNotes: async ([signedIn, spaceId, botId], store) => {
    if (!signedIn) return [];
    const docs = await notes(store, spaceId, botId);
    return docs
      .filter((doc) => !botId || !isEmptyBotMemory(doc))
      .map(({ id, path }) => ({ id, path }));
  },

  botMemoryBudget: async ([botId], store) => ({
    omittedKilobytes: omittedMemoryKilobytes(await rpc(store, "memory/budget", { botId })),
  }),

  // There is no single-note read, so the note is found in its list.
  memoryNote: async ([spaceId, botId, noteId], store) => {
    const doc = (await notes(store, spaceId, botId)).find((each) => each.id === noteId);
    if (!doc) return { ...NO_NOTE, read: true };
    return {
      read: true,
      found: true,
      id: doc.id,
      path: doc.path,
      content: doc.content,
      revision: doc.revision,
      deletable: isDeletableMemoryDocument(doc.path),
    };
  },

  // A note changed since it was read is not overwritten: the latest comes back to choose from.
  saveNote: async ([spaceId, botId, noteId, content, revision], store) => {
    let saved = { outcome: "saved", content, revision };
    const result = await reply(async () => {
      try {
        const doc = await rpc(
          store,
          "memory/update",
          { documentId: noteId, content, ...(revision > 0 ? { expectedRevision: revision } : {}) },
          inSpace(spaceId),
        );
        saved = { outcome: "saved", content: doc.content, revision: doc.revision };
      } catch (error) {
        if (code(error) === "NOT_FOUND") {
          saved = { outcome: "gone", content, revision };
          return;
        }
        if (code(error) !== "CONFLICT") throw error;
        const latest = (await notes(store, spaceId, botId)).find((each) => each.id === noteId);
        saved = latest
          ? { outcome: "changed", content: latest.content, revision: latest.revision }
          : { outcome: "gone", content, revision };
      }
    });
    return { ...result, ...saved };
  },

  // A note already deleted elsewhere is the outcome asked for.
  removeNote: ([spaceId, noteId], store) =>
    reply(async () => {
      try {
        await rpc(store, "memory/remove", { documentId: noteId }, inSpace(spaceId));
      } catch (error) {
        if (code(error) !== "NOT_FOUND") throw error;
      }
    }),
};
