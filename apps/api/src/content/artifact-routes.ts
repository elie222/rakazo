import type { Actor } from "@rakazo/contracts";
import {
  ARTIFACT_NAME_MAX_LENGTH,
  attachmentMaxBytes,
  attachmentSizeLabel,
  hasNoNulByte,
} from "@rakazo/contracts";
import { AttachmentValidationError, ClientError } from "@rakazo/core";
import { createGroupRepos, createRepos, IsolationError, runAsTenant } from "@rakazo/db";
import { getLogger, warnExpectedFailure } from "@rakazo/logging";
import type { Context, Hono } from "hono";
import type { isTrustedOrigin } from "../auth/trusted-origins.js";
import { clientErrorStatus } from "../client-error-status.js";
import { cancelBody } from "../http/http-body.js";
import { crossSiteCookieGet, crossSiteCookieRequest } from "../http/rpc-route.js";
import type { RouterDeps } from "../router.js";
import { failedOnDatabaseOutage } from "../rpc-errors.js";
import { assertShownThread } from "../threads/chat-moved.js";
import { assertPointUpload } from "../threads/point-chat.js";
import { mountChunkedArtifactUploadRoutes } from "./artifact-chunked-uploads.js";
import { createOwnedArtifactStream, openArtifactStream } from "./artifacts.js";

const ARTIFACT_PATH = "/api/artifacts";

/** The file's name rides in a header, URI-encoded, so it stays out of URL access logs. */
function fileNameHeader(request: Request) {
  try {
    return decodeURIComponent(request.headers.get("x-rakazo-file-name") ?? "");
  } catch {
    return "";
  }
}

function failure(c: Context, error: unknown, action: string) {
  // The app's error handler answers an outage with 503 and Retry-After.
  if (failedOnDatabaseOutage(error)) throw error;
  if (error instanceof IsolationError || (error as NodeJS.ErrnoException)?.code === "ENOENT")
    return c.json({ error: "Not found" }, 404);
  if (error instanceof AttachmentValidationError) return c.json({ error: error.message }, 400);
  if (error instanceof ClientError) {
    warnExpectedFailure(`artifact ${action} refused`, error);
    return c.json({ error: error.message }, clientErrorStatus(error.kind));
  }
  // A client that went away mid-transfer is not a server failure; it never sees this reply.
  if (c.req.raw.signal.aborted) return new Response(null, { status: 499 });
  getLogger().error(`artifact ${action} failed`, error);
  return c.json({ error: `Attachment ${action} failed.` }, 500);
}

/**
 * Attachment bytes as raw HTTP bodies, so a large file streams to and from storage instead of
 * sitting in memory as base64 JSON. Each route authorizes the same way as `artifacts.create`
 * and `artifacts.get`, or `artifacts.getById` for a download that names no bot or group.
 */
export function mountArtifactHttpRoutes(
  app: Hono,
  deps: Pick<RouterDeps, "prisma" | "artifacts" | "events" | "env">,
  authenticate: (request: Request) => Promise<Actor | null>,
  env: Parameters<typeof isTrustedOrigin>[1],
): void {
  const repos = createRepos(deps.prisma);
  const groupRepos = createGroupRepos(deps.prisma);
  const maxBytes = attachmentMaxBytes(deps.env);

  /** The bot a file is read or written for: the named bot, or a group's first member. */
  async function contextBot(
    actor: Actor,
    target: { botId?: string; groupId?: string },
    expectedThreadId?: string,
  ) {
    const owner = target.botId
      ? await repos.getBot(actor, target.botId)
      : await groupRepos.getGroupTarget(actor, target.groupId!);
    const botId = "members" in owner ? owner.members[0]?.bot.id : owner.id;
    if (!botId) throw new IsolationError();
    assertShownThread({ threadId: owner.thread?.id ?? "" }, expectedThreadId);
    return botId;
  }

  mountChunkedArtifactUploadRoutes(app, ARTIFACT_PATH, deps, authenticate, env, {
    contextBot,
    failure,
  });

  /** The bot or group a request names, if any; null when it names both, or a NUL byte. */
  function readTarget(c: Context) {
    // Postgres refuses NUL in text, which would surface as a server error.
    const values = [...Object.values(c.req.query()), c.req.param("artifactId") ?? ""];
    if (!values.every((value) => value === undefined || hasNoNulByte(value))) return null;
    const botId = c.req.query("botId") || undefined;
    const groupId = c.req.query("groupId") || undefined;
    return botId && groupId ? null : { botId, groupId };
  }

  app.post(ARTIFACT_PATH, async (c) => {
    const request = c.req.raw;
    try {
      if (crossSiteCookieRequest(request, env))
        return c.json({ error: "Request origin is not allowed." }, 403);
      const actor = await authenticate(request);
      if (!actor) return c.json({ error: "Unauthorized" }, 401);
      const target = readTarget(c);
      const name = fileNameHeader(request).trim();
      const mimeType = c.req.query("mimeType")?.trim() ?? "";
      const clientNonce = c.req.query("clientNonce") || undefined;
      const expectedThreadId = c.req.query("expectedThreadId") || undefined;
      const pointSource = c.req.query("pointSource") === "1";
      // A non-simple content type also keeps a cross-site form post from uploading.
      if (
        request.headers.get("content-type") !== "application/octet-stream" ||
        !request.body ||
        !(target?.botId || target?.groupId) ||
        !name ||
        !hasNoNulByte(name) ||
        name.length > ARTIFACT_NAME_MAX_LENGTH ||
        !mimeType ||
        (pointSource && mimeType !== "image/png") ||
        (clientNonce?.length ?? 0) > 200
      )
        return c.json({ error: "Invalid attachment upload." }, 400);
      if (Number(request.headers.get("content-length") ?? 0) > maxBytes)
        return c.json(
          { error: `Attachment exceeds the ${attachmentSizeLabel(maxBytes)} limit` },
          413,
        );
      const artifact = await runAsTenant(actor, async () => {
        const botId = await contextBot(actor, target, expectedThreadId);
        const upload = { ...target, botId, expectedThreadId };
        if (pointSource) await assertPointUpload(deps.prisma, actor, upload);
        return createOwnedArtifactStream({ ...deps, maxUploadSizeBytes: maxBytes }, actor, {
          ...upload,
          name,
          mimeType,
          clientNonce,
          pointSource,
          bytes: request.body!,
          signal: request.signal,
        });
      });
      await deps.events?.publishSpaceChange?.(actor.spaceId, "artifacts");
      return c.json(artifact, 200, { "cache-control": "no-store" });
    } catch (error) {
      return failure(c, error, "upload");
    } finally {
      cancelBody(request.body);
    }
  });

  app.get(`${ARTIFACT_PATH}/:artifactId`, async (c) => {
    const request = c.req.raw;
    if (crossSiteCookieGet(request, env))
      return c.json({ error: "Request origin is not allowed." }, 403);
    try {
      const actor = await authenticate(request);
      if (!actor) return c.json({ error: "Unauthorized" }, 401);
      const target = readTarget(c);
      if (!target) return c.json({ error: "Invalid artifact request." }, 400);
      const { artifact, etag, stream } = await runAsTenant(actor, async () =>
        openArtifactStream(deps, actor, {
          ...target,
          artifactId: c.req.param("artifactId"),
          contextBotId:
            target.botId || target.groupId ? await contextBot(actor, target) : undefined,
          signal: request.signal,
          ifNoneMatch: c.req.header("if-none-match"),
        }),
      );
      const cacheHeaders = {
        "cache-control": "private, no-cache",
        vary: "Cookie, Authorization",
        "x-content-type-options": "nosniff",
        etag,
      };
      if (!stream) return c.body(null, 304, cacheHeaders);
      // Storage reads after the handler returns, so each read re-enters the tenant scope. The
      // first one runs now, so a missing or undecryptable file answers with an error status.
      const iterator = stream[Symbol.asyncIterator]();
      const read = () => runAsTenant(actor, () => iterator.next());
      let next = await read();
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (next.done) return controller.close();
          controller.enqueue(next.value);
          try {
            next = await read();
          } catch (error) {
            // The response has started, so this is the only record of a storage failure.
            if (!request.signal.aborted) getLogger().error("artifact download failed", error);
            throw error;
          }
        },
        cancel: () => runAsTenant(actor, async () => void (await iterator.return?.())),
      });
      return new Response(body, {
        headers: {
          ...cacheHeaders,
          "content-type": artifact.mimeType,
          // Lets a client tell a complete file from a connection that closed early.
          "content-length": String(artifact.size),
          "content-disposition": "attachment",
          "content-security-policy": "default-src 'none'; sandbox",
        },
      });
    } catch (error) {
      return failure(c, error, "download");
    }
  });
}
