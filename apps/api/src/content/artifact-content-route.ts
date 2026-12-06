import type { AdapterContext, ArtifactStore } from "@rakazo/adapter-kit";
import { createAdapterContext } from "@rakazo/adapter-kit";
import type { Actor } from "@rakazo/contracts";
import { isStepScreenshotMimeType } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import type { Hono } from "hono";
import type { isTrustedOrigin } from "../auth/trusted-origins.js";
import { cookieAuthenticated, crossSiteCookieGet } from "../http/rpc-route.js";

/**
 * `GET /api/artifacts/:artifactId/content`: the file's bytes, decrypted as they are read.
 * A large chat file does not fit in a JSON reply, so the browser downloads it here instead.
 */
export function mountArtifactContentRoute(
  app: Hono,
  deps: {
    prisma: Pick<PrismaClient, "artifact">;
    artifacts: ArtifactStore;
    sessionActor: (request: Request) => Promise<Actor | null>;
    env: Parameters<typeof isTrustedOrigin>[1];
  },
): void {
  app.get("/api/artifacts/:artifactId/content", async (c) => {
    const headers = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
    // A page on another site can start this download with the browser's cookies.
    if (
      crossSiteCookieGet(c.req.raw, deps.env) ||
      (cookieAuthenticated(c.req.raw) && !c.req.raw.headers.get("x-rakazo-space-id")?.trim())
    ) {
      return c.text("Forbidden", 403, headers);
    }
    const actor = await deps.sessionActor(c.req.raw);
    if (!actor) return c.text("Unauthorized", 401, headers);
    const artifactId = c.req.param("artifactId");
    if (!artifactId || artifactId.includes("/") || artifactId.includes("\\"))
      return c.text("Not found", 404, headers);
    const botId = c.req.query("botId")?.trim();
    const groupId = c.req.query("groupId")?.trim();
    if (botId && groupId) return c.text("Not found", 404, headers);
    const row = await deps.prisma.artifact.findFirst({
      where: {
        id: artifactId,
        spaceId: actor.spaceId,
        ...(groupId ? { groupId } : {}),
        ...(botId ? { botId, groupId: null } : {}),
      },
    });
    // A reply's kept screenshot is for the bot's own later runs, never for a person's client.
    if (!row || isStepScreenshotMimeType(row.mimeType)) return c.text("Not found", 404, headers);
    const context: AdapterContext = {
      ...createAdapterContext(
        actor,
        row.botId ?? row.groupId ?? row.id,
        `artifact-download:${row.id}`,
      ),
      signal: c.req.raw.signal,
    };
    return new Response(byteStream(openArtifactBytes(deps.artifacts, row.storageKey, context)), {
      headers: {
        ...headers,
        "content-type": "application/octet-stream",
        "content-disposition": contentDisposition(row.name),
      },
    });
  });
}

async function* openArtifactBytes(
  artifacts: ArtifactStore,
  storageKey: string,
  context: AdapterContext,
): AsyncGenerator<Uint8Array> {
  if (artifacts.open) {
    yield* artifacts.open(storageKey, context);
    return;
  }
  yield await artifacts.get(storageKey, context);
}

function byteStream(source: AsyncIterable<Uint8Array>): ReadableStream<Uint8Array> {
  const iterator = source[Symbol.asyncIterator]();
  return new ReadableStream({
    async pull(controller) {
      const next = await iterator.next();
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
    async cancel() {
      await iterator.return?.(undefined);
    },
  });
}

/** A download name cannot break the header, and the browser keeps the original name. */
function contentDisposition(name: string): string {
  const cleaned = name.replace(/[\r\n"]/g, "").slice(0, 200) || "download";
  const ascii = cleaned.replace(/[^\x20-\x7E]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(cleaned)}`;
}
