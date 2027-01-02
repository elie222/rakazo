import type {
  AdapterContext,
  MemoryCommitRequest,
  MemoryEditContext,
  MemoryReadRequest,
  MemoryRemoveRequest,
  MemoryRevision,
  MemorySnapshot,
  MemoryStore,
} from "@rakazo/adapter-kit";
import { MemoryRevisionConflictError } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { assertCanChangeLockedBot, transaction } from "@rakazo/db";

// PostgreSQL locks the index page a save looked for its document on, not only the document, so
// first saves of unrelated documents conflict when they land together.
const SAVE_TRANSACTION = { serializable: true, contendedAttempts: 6 };

/**
 * Bot and user memory is the Space's: every member's runs read and write the same documents.
 * Member memory is one member's own with a private bot, and only reads for that member.
 */
export class MarkdownMemoryStore implements MemoryStore {
  constructor(private readonly prisma: PrismaClient) {}

  describe() {
    return {
      id: "markdown",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: { revisions: true },
    };
  }

  async readSharedContext(botId: string, context: AdapterContext) {
    const rows = await this.prisma.memoryDocument.findMany({
      where: { spaceId: context.spaceId, OR: [{ scope: "bot", botId }, { scope: "user" }] },
      orderBy: [{ updatedAt: "desc" }, { path: "asc" }],
    });
    return {
      bot: { documents: rows.filter((row) => row.scope === "bot").map(snapshotDocument) },
      user: { documents: rows.filter((row) => row.scope === "user").map(snapshotDocument) },
    };
  }

  async read(request: MemoryReadRequest, context: AdapterContext): Promise<MemorySnapshot> {
    if (request.scope === "member") {
      const documents = await this.prisma.memberMemoryDocument.findMany({
        where: {
          ...memberKey(request, context),
          ...(request.path ? { path: request.path } : {}),
        },
        orderBy: [{ updatedAt: "desc" }, { path: "asc" }],
      });
      return { documents: documents.map(snapshotDocument) };
    }
    const documents = await this.prisma.memoryDocument.findMany({
      where: {
        spaceId: context.spaceId,
        scope: request.scope,
        ...(request.botId ? { botId: request.botId } : {}),
        ...(request.path ? { path: request.path } : {}),
      },
      orderBy: [{ updatedAt: "desc" }, { path: "asc" }],
    });
    return { documents: documents.map(snapshotDocument) };
  }

  async commit(request: MemoryCommitRequest, context: MemoryEditContext): Promise<MemoryRevision> {
    if (request.scope === "member") return this.commitMember(request, context);
    // A save replaces the current content and appends its history atomically.
    // Conflicts retry the whole transaction so revision numbers use fresh state.
    return transaction(
      this.prisma,
      async (tx) => {
        if (context.manualEdit && request.scope === "bot" && request.botId)
          await assertCanChangeLockedBot(tx, context, request.botId);
        const existing = await tx.memoryDocument.findFirst({
          where: {
            spaceId: context.spaceId,
            scope: request.scope,
            botId: request.botId ?? null,
            path: request.path,
          },
        });
        if (request.expectedRevision !== undefined) {
          const live = existing?.revision ?? 0;
          if (live !== request.expectedRevision) throw new MemoryRevisionConflictError();
        }
        const doc = existing
          ? await tx.memoryDocument.update({
              where: { id: existing.id },
              data: { content: request.content, revision: existing.revision + 1 },
            })
          : await tx.memoryDocument.create({
              data: {
                spaceId: context.spaceId,
                userId: context.userId,
                botId: request.botId,
                scope: request.scope,
                path: request.path,
                content: request.content,
              },
            });
        await tx.memoryRevision.create({
          data: {
            documentId: doc.id,
            revision: doc.revision,
            content: request.content,
            sourceRunId: request.sourceRunId,
            sourceThreadId: request.sourceThreadId,
          },
        });
        return { id: doc.id, path: doc.path, revision: doc.revision, content: doc.content };
      },
      SAVE_TRANSACTION,
    );
  }

  private commitMember(
    request: MemoryCommitRequest,
    context: AdapterContext,
  ): Promise<MemoryRevision> {
    const key = memberKey(request, context);
    return transaction(
      this.prisma,
      async (tx) => {
        const existing = await tx.memberMemoryDocument.findFirst({
          where: { ...key, path: request.path },
        });
        if (request.expectedRevision !== undefined) {
          const live = existing?.revision ?? 0;
          if (live !== request.expectedRevision) throw new MemoryRevisionConflictError();
        }
        const doc = existing
          ? await tx.memberMemoryDocument.update({
              where: { id: existing.id },
              data: { content: request.content, revision: existing.revision + 1 },
            })
          : await tx.memberMemoryDocument.create({
              data: { ...key, path: request.path, content: request.content },
            });
        await tx.memberMemoryRevision.create({
          data: {
            documentId: doc.id,
            revision: doc.revision,
            content: request.content,
            sourceRunId: request.sourceRunId,
            sourceThreadId: request.sourceThreadId,
          },
        });
        return { id: doc.id, path: doc.path, revision: doc.revision, content: doc.content };
      },
      SAVE_TRANSACTION,
    );
  }

  async remove(
    request: MemoryRemoveRequest,
    context: MemoryEditContext,
  ): Promise<{ removed: boolean }> {
    if (request.scope === "member") {
      const { count } = await this.prisma.memberMemoryDocument.deleteMany({
        where: {
          ...(request.id ? { id: request.id } : {}),
          ...memberKey(request, context),
          path: request.path,
        },
      });
      return { removed: count > 0 };
    }
    // Revisions cascade with the document row.
    const remove = (db: Pick<PrismaClient, "memoryDocument">) =>
      db.memoryDocument.deleteMany({
        where: {
          ...(request.id ? { id: request.id } : {}),
          spaceId: context.spaceId,
          scope: request.scope,
          botId: request.botId ?? null,
          path: request.path,
        },
      });
    const { botId } = request;
    const { count } =
      context.manualEdit && request.scope === "bot" && botId
        ? await this.prisma.$transaction(async (tx) => {
            await assertCanChangeLockedBot(tx, context, botId);
            return remove(tx);
          })
        : await remove(this.prisma);
    return { removed: count > 0 };
  }
}

function snapshotDocument(doc: {
  id: string;
  path: string;
  content: string;
  revision: number;
  updatedAt: Date;
}) {
  return {
    id: doc.id,
    path: doc.path,
    content: doc.content,
    revision: doc.revision,
    updatedAt: doc.updatedAt.toISOString(),
  };
}

function memberKey(
  request: { botId?: string; memberUserId?: string },
  context: AdapterContext,
): { spaceId: string; botId: string; memberUserId: string } {
  if (!request.botId) throw new Error("Member memory needs its bot");
  return {
    spaceId: context.spaceId,
    botId: request.botId,
    memberUserId: request.memberUserId ?? context.userId,
  };
}
