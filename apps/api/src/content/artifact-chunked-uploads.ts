import { randomUUID } from "node:crypto";
import type { ArtifactStore } from "@rakazo/adapter-kit";
import { createAdapterContext } from "@rakazo/adapter-kit";
import type { Actor } from "@rakazo/contracts";
import {
  ARTIFACT_NAME_MAX_LENGTH,
  ATTACHMENT_UPLOAD_CHUNK_BYTES,
  ATTACHMENT_UPLOAD_CHUNK_MAX_BYTES,
  attachmentMaxBytes,
  attachmentSizeLabel,
  hasNoNulByte,
} from "@rakazo/contracts";
import { AttachmentValidationError, ClientError } from "@rakazo/core";
import { deriveKey, signedToken } from "@rakazo/core/node/signed-token";
import type { PrismaClient } from "@rakazo/db";
import { IsolationError, runAsSystem, runAsTenant } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { allowSharedRate } from "../auth/shared-rate-limit.js";
import type { isTrustedOrigin } from "../auth/trusted-origins.js";
import { cancelBody } from "../http/http-body.js";
import { requestBodyLimit } from "../http/request-body-limit.js";
import { crossSiteCookieRequest } from "../http/rpc-route.js";
import type { RouterDeps } from "../router.js";
import { assertPointUpload } from "../threads/point-chat.js";
import { createOwnedArtifactStream, resolveOwnedAttachmentMimeType } from "./artifacts.js";

const UPLOAD_TTL_MS = 2 * 60 * 60 * 1000;
const UPLOAD_TOKEN_HEADER = "x-rakazo-upload-token";
const MAX_PARTS = 1_000;
const MAX_UPLOAD_CONTROL_JSON_BYTES = 256 * 1024;
const EXPIRED_PART_SWEEP_BATCH_SIZE = 200;

export const CHUNKED_UPLOAD_INIT_RATE_LIMIT = {
  maxRequests: 60,
  windowMs: 10 * 60_000,
} as const;

export const CHUNKED_UPLOAD_PART_RATE_LIMIT = {
  maxRequests: 600,
  windowMs: 10 * 60_000,
} as const;

const InitUploadSchema = z
  .object({
    botId: z.string().min(1).max(200).optional(),
    groupId: z.string().min(1).max(200).optional(),
    name: z.string().trim().min(1).max(ARTIFACT_NAME_MAX_LENGTH),
    mimeType: z.string().trim().min(1).max(200),
    size: z.number().int().positive(),
    chunkSize: z.number().int().min(1).max(ATTACHMENT_UPLOAD_CHUNK_MAX_BYTES).optional(),
    clientNonce: z.string().min(1).max(200).optional(),
    expectedThreadId: z.string().min(1).max(200).optional(),
    pointSource: z.boolean().optional(),
  })
  .strict();

const UploadSessionTokenSchema = z.object({
  uploadId: z.string().min(1),
  spaceId: z.string().min(1),
  userId: z.string().min(1),
  botId: z.string().min(1),
  groupId: z.string().min(1).optional(),
  name: z.string().min(1),
  mimeType: z.string().min(1),
  size: z.number().int().positive(),
  partCount: z.number().int().min(1).max(MAX_PARTS),
  clientNonce: z.string().min(1).optional(),
  expectedThreadId: z.string().min(1).optional(),
  pointSource: z.boolean().optional(),
  exp: z.number().int(),
});

const PartReceiptTokenSchema = z.object({
  uploadId: z.string().min(1),
  spaceId: z.string().min(1),
  userId: z.string().min(1),
  partNumber: z.number().int().min(1).max(MAX_PARTS),
  storageKey: z.string().min(1),
  size: z.number().int().positive(),
  exp: z.number().int(),
});

const CompleteUploadSchema = z
  .object({
    parts: z
      .array(
        z.object({
          partNumber: z.number().int().min(1).max(MAX_PARTS),
          receipt: z.string().min(1),
        }),
      )
      .min(1)
      .max(MAX_PARTS),
  })
  .strict();

const AbortUploadSchema = z
  .object({
    receipts: z.array(z.string().min(1)).max(MAX_PARTS).default([]),
  })
  .strict();

async function readJsonBody(c: Context): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    return null;
  }
}

function uploadSigningKey(env: { encryptionKey?: string; authSecret?: string }): Buffer {
  const root = env.encryptionKey || env.authSecret || "rakazo-local-upload-signing";
  return deriveKey(root, "rakazo:artifact-upload:v1");
}

function isTerminalCompleteError(error: unknown): boolean {
  return (
    error instanceof AttachmentValidationError ||
    error instanceof ClientError ||
    error instanceof IsolationError ||
    (error as NodeJS.ErrnoException)?.code === "ENOENT"
  );
}

/**
 * Removes expired staged upload part blobs and their tracking rows.
 * Leaves rows in place if blob removal fails transiently so a later sweep retries them.
 */
export function sweepExpiredArtifactUploadParts(deps: {
  prisma: PrismaClient;
  artifacts: ArtifactStore;
}): (signal?: AbortSignal) => Promise<number> {
  return async (signal?: AbortSignal) => {
    let removedCount = 0;
    while (!signal?.aborted) {
      const now = new Date();
      const expired = await runAsSystem("list expired artifact upload parts", () =>
        deps.prisma.artifactUploadPart.findMany({
          where: { expiresAt: { lt: now } },
          select: { id: true, spaceId: true, userId: true, storageKey: true },
          orderBy: { expiresAt: "asc" },
          take: EXPIRED_PART_SWEEP_BATCH_SIZE,
        }),
      );
      if (expired.length === 0) break;

      const removableIds: string[] = [];
      for (const part of expired) {
        if (signal?.aborted) break;
        const context = createAdapterContext(
          { spaceId: part.spaceId, userId: part.userId },
          "artifact-upload-sweep",
          `artifact-upload-sweep:${part.id}`,
        );
        try {
          await deps.artifacts.remove(part.storageKey, context);
          removableIds.push(part.id);
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
            removableIds.push(part.id);
          } else {
            getLogger().error("expired artifact upload part cleanup failed", error);
          }
        }
      }

      if (removableIds.length > 0) {
        await runAsSystem("delete expired artifact upload parts", () =>
          deps.prisma.artifactUploadPart.deleteMany({
            where: { id: { in: removableIds } },
          }),
        );
        removedCount += removableIds.length;
      }

      if (removableIds.length < expired.length) break;
    }
    return removedCount;
  };
}

/**
 * Chunked resumable uploads under `/api/artifacts/uploads`. Each part streams through the API as
 * a bounded binary body (<= 32 MiB, under 100 MB proxy limits) and is Space-key encrypted in the
 * configured ArtifactStore. Staged parts are tracked in `artifact_upload_parts` so superseded
 * retries, aborts, terminal completion failures, expired uploads, and deleted Spaces all reclaim
 * their blobs.
 */
export function mountChunkedArtifactUploadRoutes(
  app: Hono,
  basePath: string,
  deps: Pick<RouterDeps, "prisma" | "artifacts" | "events" | "env">,
  authenticate: (request: Request) => Promise<Actor | null>,
  env: Parameters<typeof isTrustedOrigin>[1] & { encryptionKey?: string; authSecret?: string },
  helpers: {
    contextBot: (
      actor: Actor,
      target: { botId?: string; groupId?: string },
      expectedThreadId?: string,
    ) => Promise<string>;
    failure: (c: Context, error: unknown, action: string) => Response;
  },
): void {
  const maxBytes = attachmentMaxBytes(deps.env);
  const key = uploadSigningKey(env);
  const sessionTokens = signedToken(key, UploadSessionTokenSchema, (value) => value.exp);
  const partReceipts = signedToken(key, PartReceiptTokenSchema, (value) => value.exp);
  const uploadsPath = `${basePath}/uploads`;

  async function requireAuth(c: Context): Promise<Actor | Response> {
    if (crossSiteCookieRequest(c.req.raw, env)) {
      return c.json({ error: "Request origin is not allowed." }, 403);
    }
    const actor = await authenticate(c.req.raw);
    return actor ?? c.json({ error: "Unauthorized" }, 401);
  }

  function verifySession(c: Context, actor: Actor, uploadId: string) {
    const raw = c.req.header(UPLOAD_TOKEN_HEADER);
    if (!raw) return null;
    const token = sessionTokens.verify(raw);
    if (
      !token ||
      token.uploadId !== uploadId ||
      token.spaceId !== actor.spaceId ||
      token.userId !== actor.userId
    ) {
      return null;
    }
    return token;
  }

  async function enforceUploadRateLimit(
    userId: string,
    bucket: "init" | "part",
    limit: { maxRequests: number; windowMs: number },
  ): Promise<void> {
    const allowed = await allowSharedRate(
      deps.prisma,
      `artifact-upload-${bucket}:${userId}`,
      limit.maxRequests,
      limit.windowMs,
      `artifact upload ${bucket} rate limit`,
    );
    if (!allowed) {
      throw new ClientError(
        "TOO_MANY_REQUESTS",
        "Too many attachment upload requests. Wait a few minutes and try again.",
      );
    }
  }

  async function cleanupUploadParts(
    auth: Actor,
    uploadId: string,
    context: ReturnType<typeof createAdapterContext>,
    extraStorageKeys: readonly string[] = [],
  ): Promise<void> {
    const tracked = await bestEffort(
      "list staged upload parts for cleanup",
      runAsTenant(auth, () =>
        deps.prisma.artifactUploadPart.findMany({
          where: { uploadId, spaceId: auth.spaceId, userId: auth.userId },
          select: { storageKey: true },
        }),
      ),
    );
    const keys = new Set<string>(extraStorageKeys);
    for (const row of tracked ?? []) keys.add(row.storageKey);
    const failedKeys = new Set<string>();
    for (const storageKey of keys) {
      try {
        await deps.artifacts.remove(storageKey, context);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
          failedKeys.add(storageKey);
          getLogger().error("remove staged upload part failed", error);
        }
      }
    }
    await bestEffort(
      "delete staged upload part rows",
      runAsTenant(auth, () =>
        deps.prisma.artifactUploadPart.deleteMany({
          where: {
            uploadId,
            spaceId: auth.spaceId,
            userId: auth.userId,
            ...(failedKeys.size > 0 ? { storageKey: { notIn: [...failedKeys] } } : {}),
          },
        }),
      ),
    );
  }

  const jsonLimit = requestBodyLimit(MAX_UPLOAD_CONTROL_JSON_BYTES);

  app.post(uploadsPath, jsonLimit, async (c) => {
    try {
      const auth = await requireAuth(c);
      if (auth instanceof Response) return auth;
      await enforceUploadRateLimit(auth.userId, "init", CHUNKED_UPLOAD_INIT_RATE_LIMIT);
      const parsed = InitUploadSchema.safeParse(await readJsonBody(c));
      if (!parsed.success) return c.json({ error: "Invalid attachment upload." }, 400);
      const input = parsed.data;
      if (
        Boolean(input.botId) === Boolean(input.groupId) ||
        !hasNoNulByte(input.name) ||
        !hasNoNulByte(input.mimeType) ||
        (input.pointSource && input.mimeType !== "image/png")
      ) {
        return c.json({ error: "Invalid attachment upload." }, 400);
      }
      if (input.size > maxBytes) {
        return c.json(
          { error: `Attachment exceeds the ${attachmentSizeLabel(maxBytes)} limit` },
          413,
        );
      }
      const mimeType = resolveOwnedAttachmentMimeType(input.name, input.mimeType);
      const chunkSize = Math.min(input.chunkSize ?? ATTACHMENT_UPLOAD_CHUNK_BYTES, maxBytes);
      const partCount = Math.ceil(input.size / chunkSize);
      if (partCount < 1 || partCount > MAX_PARTS) {
        return c.json({ error: "Attachment requires too many parts." }, 400);
      }
      const botId = await runAsTenant(auth, async () => {
        const target = { botId: input.botId, groupId: input.groupId };
        const resolved = await helpers.contextBot(auth, target, input.expectedThreadId);
        if (input.pointSource) {
          await assertPointUpload(deps.prisma, auth, {
            ...target,
            botId: resolved,
            expectedThreadId: input.expectedThreadId,
          });
        }
        return resolved;
      });
      const uploadId = randomUUID();
      const uploadToken = sessionTokens.sign({
        uploadId,
        spaceId: auth.spaceId,
        userId: auth.userId,
        botId,
        ...(input.groupId ? { groupId: input.groupId } : {}),
        name: input.name,
        mimeType,
        size: input.size,
        partCount,
        ...(input.clientNonce ? { clientNonce: input.clientNonce } : {}),
        ...(input.expectedThreadId ? { expectedThreadId: input.expectedThreadId } : {}),
        ...(input.pointSource ? { pointSource: true } : {}),
        exp: Date.now() + UPLOAD_TTL_MS,
      });
      return c.json({ uploadId, uploadToken, chunkSize, partCount }, 200, {
        "cache-control": "no-store",
      });
    } catch (error) {
      return helpers.failure(c, error, "upload");
    }
  });

  app.put(`${uploadsPath}/:uploadId/parts/:partNumber`, async (c) => {
    const request = c.req.raw;
    try {
      const auth = await requireAuth(c);
      if (auth instanceof Response) return auth;
      const uploadId = c.req.param("uploadId");
      const partNumber = Number(c.req.param("partNumber"));
      const session = verifySession(c, auth, uploadId);
      if (
        !session ||
        !Number.isInteger(partNumber) ||
        partNumber < 1 ||
        partNumber > session.partCount ||
        request.headers.get("content-type") !== "application/octet-stream" ||
        !request.body
      ) {
        return c.json({ error: "Invalid attachment upload part." }, 400);
      }
      await enforceUploadRateLimit(auth.userId, "part", CHUNKED_UPLOAD_PART_RATE_LIMIT);
      const chunkMax = Math.min(ATTACHMENT_UPLOAD_CHUNK_MAX_BYTES, maxBytes);
      if (Number(request.headers.get("content-length") ?? 0) > chunkMax) {
        return c.json({ error: "Upload chunk is too large." }, 413);
      }
      let size = 0;
      const bounded = async function* () {
        for await (const chunk of request.body!) {
          size += chunk.byteLength;
          if (size > chunkMax) {
            throw new AttachmentValidationError("Upload chunk is too large.");
          }
          yield chunk;
        }
        if (size === 0) throw new AttachmentValidationError("Upload chunk is empty.");
      };
      const cleanupContext = createAdapterContext(
        auth,
        session.botId,
        `artifact-upload-part:${uploadId}:${partNumber}`,
      );
      const stored = await deps.artifacts.putStream(
        {
          name: `upload-part-${uploadId}-${partNumber}.bin`,
          mimeType: "application/octet-stream",
          bytes: bounded(),
        },
        { ...cleanupContext, signal: request.signal },
      );

      let previousStorageKey: string | null = null;
      try {
        previousStorageKey = await runAsTenant(auth, () =>
          deps.prisma.$transaction(async (tx) => {
            const existing = await tx.artifactUploadPart.findUnique({
              where: { uploadId_partNumber: { uploadId, partNumber } },
              select: { storageKey: true, spaceId: true, userId: true },
            });
            if (
              existing &&
              (existing.spaceId !== auth.spaceId || existing.userId !== auth.userId)
            ) {
              throw new AttachmentValidationError("Invalid attachment upload part.");
            }
            const priorStorageKey = existing?.storageKey ?? null;
            await tx.artifactUploadPart.upsert({
              where: { uploadId_partNumber: { uploadId, partNumber } },
              create: {
                uploadId,
                spaceId: auth.spaceId,
                userId: auth.userId,
                partNumber,
                storageKey: stored.id,
                size,
                expiresAt: new Date(session.exp),
              },
              update: {
                storageKey: stored.id,
                size,
                expiresAt: new Date(session.exp),
              },
            });
            return priorStorageKey;
          }),
        );
      } catch (error) {
        await bestEffort(
          "remove untracked upload part",
          deps.artifacts.remove(stored.id, cleanupContext),
        );
        throw error;
      }

      if (previousStorageKey && previousStorageKey !== stored.id) {
        await bestEffort(
          "remove superseded upload part",
          deps.artifacts.remove(previousStorageKey, cleanupContext),
        );
      }

      const receipt = partReceipts.sign({
        uploadId,
        spaceId: auth.spaceId,
        userId: auth.userId,
        partNumber,
        storageKey: stored.id,
        size,
        exp: session.exp,
      });
      return c.json({ partNumber, size, receipt }, 200, { "cache-control": "no-store" });
    } catch (error) {
      return helpers.failure(c, error, "upload");
    } finally {
      cancelBody(request.body);
    }
  });

  app.post(`${uploadsPath}/:uploadId/complete`, jsonLimit, async (c) => {
    const request = c.req.raw;
    const verifiedParts: Array<{ partNumber: number; storageKey: string; size: number }> = [];
    let authActor: Actor | null = null;
    let activeUploadId: string | null = null;
    let cleanupContext: ReturnType<typeof createAdapterContext> | null = null;
    try {
      const auth = await requireAuth(c);
      if (auth instanceof Response) return auth;
      authActor = auth;
      const uploadId = c.req.param("uploadId");
      activeUploadId = uploadId;
      const session = verifySession(c, auth, uploadId);
      if (!session) return c.json({ error: "Invalid or expired upload session." }, 400);
      const parsed = CompleteUploadSchema.safeParse(await readJsonBody(c));
      if (!parsed.success || parsed.data.parts.length !== session.partCount) {
        return c.json({ error: "Invalid attachment upload completion." }, 400);
      }
      const seen = new Set<number>();
      let totalSize = 0;
      for (const entry of parsed.data.parts) {
        const verified = partReceipts.verify(entry.receipt);
        if (
          !verified ||
          verified.uploadId !== uploadId ||
          verified.spaceId !== auth.spaceId ||
          verified.userId !== auth.userId ||
          verified.partNumber !== entry.partNumber ||
          seen.has(entry.partNumber)
        ) {
          return c.json({ error: "Invalid attachment upload part receipt." }, 400);
        }
        seen.add(entry.partNumber);
        totalSize += verified.size;
        verifiedParts.push({
          partNumber: verified.partNumber,
          storageKey: verified.storageKey,
          size: verified.size,
        });
      }
      verifiedParts.sort((a, b) => a.partNumber - b.partNumber);
      if (
        totalSize !== session.size ||
        totalSize > maxBytes ||
        verifiedParts.some((part, index) => part.partNumber !== index + 1)
      ) {
        return c.json({ error: "Uploaded parts do not match expected size." }, 400);
      }

      cleanupContext = createAdapterContext(
        auth,
        session.botId,
        `artifact-upload-complete:${uploadId}`,
      );
      const readContext = { ...cleanupContext, signal: request.signal };
      const combined = async function* () {
        for (const part of verifiedParts) {
          yield* deps.artifacts.getStream(part.storageKey, readContext);
        }
      };

      const artifact = await runAsTenant(auth, async () => {
        const target = session.groupId ? { groupId: session.groupId } : { botId: session.botId };
        const botId = await helpers.contextBot(auth, target, session.expectedThreadId);
        const upload = { ...target, botId, expectedThreadId: session.expectedThreadId };
        if (session.pointSource) await assertPointUpload(deps.prisma, auth, upload);
        return createOwnedArtifactStream({ ...deps, maxUploadSizeBytes: maxBytes }, auth, {
          ...upload,
          name: session.name,
          mimeType: session.mimeType,
          clientNonce: session.clientNonce,
          pointSource: session.pointSource,
          bytes: combined(),
          signal: request.signal,
        });
      });
      await deps.events?.publishSpaceChange?.(auth.spaceId, "artifacts");
      await cleanupUploadParts(
        auth,
        uploadId,
        cleanupContext,
        verifiedParts.map((part) => part.storageKey),
      );
      return c.json(artifact, 200, { "cache-control": "no-store" });
    } catch (error) {
      if (authActor && activeUploadId && cleanupContext && isTerminalCompleteError(error)) {
        await cleanupUploadParts(
          authActor,
          activeUploadId,
          cleanupContext,
          verifiedParts.map((part) => part.storageKey),
        );
      }
      return helpers.failure(c, error, "upload");
    }
  });

  app.delete(`${uploadsPath}/:uploadId`, jsonLimit, async (c) => {
    try {
      const auth = await requireAuth(c);
      if (auth instanceof Response) return auth;
      const uploadId = c.req.param("uploadId");
      const session = verifySession(c, auth, uploadId);
      if (!session) return c.json({ ok: true }, 200);
      const parsed = AbortUploadSchema.safeParse((await readJsonBody(c)) ?? {});
      const receiptStorageKeys: string[] = [];
      if (parsed.success) {
        for (const receipt of parsed.data.receipts) {
          const verified = partReceipts.verify(receipt);
          if (
            verified &&
            verified.uploadId === uploadId &&
            verified.spaceId === auth.spaceId &&
            verified.userId === auth.userId
          ) {
            receiptStorageKeys.push(verified.storageKey);
          }
        }
      }
      const context = createAdapterContext(
        auth,
        session.botId,
        `artifact-upload-abort:${uploadId}`,
      );
      await cleanupUploadParts(auth, uploadId, context, receiptStorageKeys);
      return c.json({ ok: true }, 200);
    } catch (error) {
      return helpers.failure(c, error, "upload");
    }
  });
}
