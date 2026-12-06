import type { ArtifactStore } from "@rakazo/adapter-kit";
import { ObjectStorageUnavailableError } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import {
  ARTIFACT_NAME_MAX_LENGTH,
  ATTACHMENT_MAX_BYTES,
  attachmentSizeLabel,
} from "@rakazo/contracts";
import { AttachmentValidationError } from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { createGroupRepos, createRepos, IsolationError } from "@rakazo/db";
import { getLogger, warnExpectedFailure } from "@rakazo/logging";
import type { Hono } from "hono";
import { cancelBody } from "../http/http-body.js";
import { createOwnedArtifactStream, openArtifactStream } from "./artifacts.js";

export const ARTIFACT_HTTP_PATH = "/api/artifacts";

export interface ArtifactHttpDeps {
  prisma: PrismaClient;
  artifacts: ArtifactStore;
  events?: Pick<ThreadEvents, "publishSpaceChange">;
  maxUploadSizeBytes?: number;
  env?: { maxUploadSizeBytes?: number };
}

async function* readableBodyChunks(body: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      if (value && value.byteLength > 0) yield value;
    }
  } finally {
    cancelBody(reader);
    reader.releaseLock();
  }
}

function contentDispositionHeader(name: string): string {
  const asciiFallback =
    name
      .replace(/[\r\n"\\]/g, "_")
      .replace(/[^\x20-\x7e]/g, "_")
      .trim() || "download";
  const encoded = encodeURIComponent(name).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

async function toWebStream(
  iterable: AsyncIterable<Uint8Array>,
): Promise<ReadableStream<Uint8Array>> {
  const iterator = iterable[Symbol.asyncIterator]();
  // Pull the first chunk before flushing 200 headers so missing files or decryption errors return an HTTP error.
  const first = await iterator.next();
  let initial: IteratorResult<Uint8Array> | null = first;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = initial ?? (await iterator.next());
        initial = null;
        if (next.done) {
          controller.close();
          return;
        }
        controller.enqueue(next.value);
      } catch (error) {
        controller.error(error);
      }
    },
    async cancel() {
      await iterator.return?.();
    },
  });
}

export function mountArtifactHttpRoutes(
  app: Hono,
  deps: ArtifactHttpDeps,
  authenticate: (request: Request) => Promise<Actor | null>,
): void {
  const repos = createRepos(deps.prisma);
  const groupRepos = createGroupRepos(deps.prisma);
  const maxUploadSizeBytes =
    deps.maxUploadSizeBytes ?? deps.env?.maxUploadSizeBytes ?? ATTACHMENT_MAX_BYTES;

  app.post(ARTIFACT_HTTP_PATH, async (c) => {
    const request = c.req.raw;
    const actor = await authenticate(request);
    if (!actor) {
      cancelBody(request.body);
      return c.json({ error: "Unauthorized" }, 401);
    }
    // A non-simple content type prevents cross-site HTML form posts from reaching uploads.
    const contentType = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
    if (contentType !== "application/octet-stream" || !request.body) {
      cancelBody(request.body);
      return c.json({ error: "Send attachment bytes as application/octet-stream." }, 415);
    }

    const botIdParam = c.req.query("botId")?.trim() || undefined;
    const groupIdParam = c.req.query("groupId")?.trim() || undefined;
    const name = c.req.query("name")?.trim() ?? "";
    const mimeType = c.req.query("mimeType")?.trim() ?? "";
    const clientNonce = c.req.query("clientNonce")?.trim() || undefined;
    const description = c.req.query("description") || undefined;

    if (
      Boolean(botIdParam) === Boolean(groupIdParam) ||
      !name ||
      name.length > ARTIFACT_NAME_MAX_LENGTH ||
      !mimeType ||
      (clientNonce && clientNonce.length > 200) ||
      (description && description.length > 500)
    ) {
      cancelBody(request.body);
      return c.json({ error: "Invalid attachment upload parameters." }, 400);
    }

    const contentLengthHeader = request.headers.get("content-length");
    if (contentLengthHeader !== null && !request.headers.has("transfer-encoding")) {
      const declared = /^[0-9]+$/.test(contentLengthHeader)
        ? Number(contentLengthHeader)
        : Number.NaN;
      if (!Number.isSafeInteger(declared) || declared < 0 || declared > maxUploadSizeBytes) {
        cancelBody(request.body);
        return c.json(
          { error: `Attachment exceeds the ${attachmentSizeLabel(maxUploadSizeBytes)} limit` },
          413,
        );
      }
    }

    let resolvedBotId: string | undefined;
    try {
      resolvedBotId = botIdParam
        ? (await repos.getBot(actor, botIdParam)).id
        : (await groupRepos.getGroupTarget(actor, groupIdParam!)).members[0]?.bot.id;
    } catch (error) {
      cancelBody(request.body);
      if (error instanceof IsolationError) return c.json({ error: "Not found" }, 404);
      throw error;
    }
    if (!resolvedBotId) {
      cancelBody(request.body);
      return c.json({ error: "Not found" }, 404);
    }

    try {
      const artifact = await createOwnedArtifactStream(
        { prisma: deps.prisma, artifacts: deps.artifacts, maxUploadSizeBytes },
        actor,
        {
          botId: resolvedBotId,
          groupId: groupIdParam,
          name,
          description,
          mimeType,
          bytes: readableBodyChunks(request.body),
          clientNonce,
          signal: request.signal,
        },
      );
      cancelBody(request.body);
      await deps.events?.publishSpaceChange?.(actor.spaceId, "artifacts");
      return c.json(artifact, 200, { "cache-control": "no-store" });
    } catch (error) {
      cancelBody(request.body);
      if (error instanceof AttachmentValidationError) {
        const status = error.message.includes("limit") ? 413 : 400;
        return c.json({ error: error.message }, status);
      }
      if (error instanceof IsolationError) {
        return c.json({ error: "Not found" }, 404);
      }
      if (error instanceof ObjectStorageUnavailableError) {
        warnExpectedFailure("artifact storage unavailable", error);
        return c.json({ error: error.message }, 503);
      }
      getLogger().error("artifact upload failed", error);
      return c.json({ error: "Attachment upload failed." }, 500);
    }
  });

  app.get(`${ARTIFACT_HTTP_PATH}/:artifactId`, async (c) => {
    const request = c.req.raw;
    const actor = await authenticate(request);
    if (!actor) {
      return c.json({ error: "Unauthorized" }, 401);
    }
    const artifactId = c.req.param("artifactId");
    const botId = c.req.query("botId")?.trim() || undefined;
    const groupId = c.req.query("groupId")?.trim() || undefined;
    if (!artifactId || (botId && groupId)) {
      return c.json({ error: "Invalid artifact request." }, 400);
    }

    try {
      let contextBotId: string | undefined;
      if (groupId) {
        const group = await groupRepos.getGroupTarget(actor, groupId);
        contextBotId = group.members[0]?.bot.id;
        if (!contextBotId) throw new IsolationError();
      } else if (botId) {
        await repos.getBot(actor, botId);
        contextBotId = botId;
      }
      const { artifact, stream, isDynamicSize } = await openArtifactStream(
        { prisma: deps.prisma, artifacts: deps.artifacts },
        actor,
        { artifactId, botId, groupId, contextBotId, signal: request.signal },
      );
      const body = await toWebStream(stream);
      const headers = new Headers({
        "content-type": artifact.mimeType,
        "content-disposition": contentDispositionHeader(artifact.name),
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'; sandbox",
        "cache-control": "private, no-store",
      });
      if (!isDynamicSize && artifact.size >= 0) {
        headers.set("content-length", String(artifact.size));
      }
      return new Response(body, { status: 200, headers });
    } catch (error) {
      if (error instanceof IsolationError) {
        return c.json({ error: "Not found" }, 404);
      }
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        return c.json({ error: "Not found" }, 404);
      }
      if (error instanceof ObjectStorageUnavailableError) {
        warnExpectedFailure("artifact storage unavailable", error);
        return c.json({ error: error.message }, 503);
      }
      getLogger().error("artifact download failed", error);
      return c.json({ error: "Could not load artifact." }, 500);
    }
  });
}
