import { ORPCError } from "@orpc/server";
import type { Actor, PageAppView, PageAskEvent } from "@rakazo/contracts";
import {
  PAGE_APP_API_PATH,
  PAGE_STATE_MAX_BYTES,
  PageAppAbilitiesBodySchema,
  PageAppCollectionReadBodySchema,
  PageAppCollectionWriteBodySchema,
  PageAppSourceBodySchema,
  PageAppStateBodySchema,
  PageAskInputSchema,
  pageSourceErrorOf,
} from "@rakazo/contracts";
import { abortableDelay, ClientError } from "@rakazo/core";
import { assertSpaceNotPaused, IsolationError, pageChangesScope, runAsTenant } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { widgetValues } from "@rakazo/page-kit/compile";
import type { Context, Hono } from "hono";
import { clientErrorStatus } from "../client-error-status.js";
import { readBoundedBody } from "../http/http-body.js";
import { throttleKey, windowCounter } from "../http/window-counter.js";
import type { RouterDeps } from "../router.js";
import { HEARTBEAT, withHeartbeats } from "../routes/shared.js";
import type { PageAppAccess } from "./page-apps.js";
import {
  pageAppFromToken,
  pageAppVersion,
  revokePageAppToken,
  setPageAppAbilities,
} from "./page-apps.js";
import { askFromPage } from "./page-ask.js";
import { getPageImage, savePageReaderState } from "./page-collaboration.js";
import { pageCollections } from "./page-collections.js";
import {
  followPageSource,
  pageSourceReader,
  pageSourceTickSeconds,
  storedPageBinding,
} from "./page-source.js";
import { mountPageWebApp, PAGE_APP_HEADERS } from "./page-web-app.js";
import { getPage, getPageSummary, storedWidget } from "./pages.js";

const MINUTE_MS = 60_000;
const REQUESTS_PER_APP_PER_MINUTE = 600;
/** A token is 32 random bytes; this only keeps guesses from loading the database. */
const REQUESTS_PER_IP_PER_MINUTE = 1_200;
const HEARTBEAT_MS = 25_000;
const SMALL_BODY_BYTES = 4 * 1024;
const PAGE_ASK_BODY_BYTES = 16 * 1024;
const RECORD_BODY_BYTES = 256 * 1024;

export type PageAppRouteDeps = RouterDeps & {
  sessionActor: (request: Request, spaceId?: string | null) => Promise<Actor | null>;
};

/**
 * What an installed page app reads and writes, with its own token and nothing else: its page,
 * that page's pictures, its owner's saved values on it, and which abilities the owner approved.
 * Also what a browser reads to install a page, with the owner's session.
 */
export function mountPageAppRoutes(
  app: Hono,
  deps: PageAppRouteDeps,
  clientIp: (c: Context) => string | undefined,
) {
  mountPageWebApp(app, deps);
  const requests = windowCounter(MINUTE_MS);
  const addresses = windowCounter(MINUTE_MS);

  async function withApp(
    c: Context,
    handle: (access: PageAppAccess, stillAuthorized: () => Promise<boolean>) => Promise<Response>,
  ): Promise<Response> {
    if (addresses(throttleKey(clientIp(c))) > REQUESTS_PER_IP_PER_MINUTE)
      return c.json({ error: "Too many requests" }, 429, {
        ...PAGE_APP_HEADERS,
        "retry-after": "60",
      });
    const authorization = c.req.header("authorization");
    const access = await pageAppFromToken(deps.prisma, authorization);
    if (!access) return c.json({ error: "Unauthorized" }, 401, PAGE_APP_HEADERS);
    if (requests(access.appId) > REQUESTS_PER_APP_PER_MINUTE)
      return c.json({ error: "Too many requests" }, 429, {
        ...PAGE_APP_HEADERS,
        "retry-after": "60",
      });
    try {
      // A long-lived response asks again, so a revoked token or a removed owner ends it.
      const stillAuthorized = async () =>
        (await pageAppFromToken(deps.prisma, authorization))?.appId === access.appId;
      await assertSpaceNotPaused(deps.prisma, access.actor.spaceId);
      return await runAsTenant(access.actor, () => handle(access, stillAuthorized));
    } catch (error) {
      if (error instanceof IsolationError)
        return c.json({ error: "Not found" }, 404, PAGE_APP_HEADERS);
      if (error instanceof ClientError)
        return c.json(
          { error: error.message, code: error.code },
          clientErrorStatus(error.kind),
          PAGE_APP_HEADERS,
        );
      // The send path the RPC routes share refuses with an RPC error (no usable model, say);
      // its status is the answer here too, not a server error.
      if (error instanceof ORPCError && error.status < 500)
        return c.json(
          { error: error.message, code: error.code },
          error.status as 400,
          PAGE_APP_HEADERS,
        );
      throw error;
    }
  }

  async function jsonBody(c: Context, maxBytes: number): Promise<unknown> {
    const text = await readBoundedBody(c.req.raw, maxBytes);
    if (text === null) return undefined;
    try {
      return JSON.parse(text);
    } catch {
      return undefined;
    }
  }

  app.get(PAGE_APP_API_PATH, (c) =>
    withApp(c, async (access) => {
      const page = await getPage({ ...deps, webOrigin: deps.env.webOrigin }, access.actor, {
        pageId: access.pageId,
      });
      const view: PageAppView = { appId: access.appId, page, approved: access.abilities };
      return c.json(view, 200, PAGE_APP_HEADERS);
    }),
  );

  app.get(`${PAGE_APP_API_PATH}/widget`, (c) =>
    withApp(c, async (access, stillAuthorized) => {
      const { actor, pageId } = access;
      const page = await getPageSummary(deps.prisma, actor, pageId);
      const version = page.currentVersion;
      const stored =
        page.visibility === "private" &&
        (await deps.prisma.pageVersion.findUnique({
          where: { pageId_version: { pageId, version } },
          select: { source: true },
        }));
      const widget = stored && storedWidget(stored.source);
      if (!widget || widget.binding !== c.req.query("binding"))
        return c.json({ error: "Update widget in Rakazo" }, 409, PAGE_APP_HEADERS);
      const reading = widget.live
        ? await pageSourceReader(deps)(actor, { pageId, version, sourceId: widget.id })
        : { value: widget.snapshot, asOf: page.updatedAt };
      if (!(await stillAuthorized()))
        return c.json({ error: "Unauthorized" }, 401, PAGE_APP_HEADERS);
      return c.json(
        {
          title: page.title,
          layout: widget.layout,
          items: widgetValues(widget, reading.value),
          asOf: reading.asOf,
        },
        200,
        PAGE_APP_HEADERS,
      );
    }),
  );

  app.get(`${PAGE_APP_API_PATH}/images/:imageId`, (c) =>
    withApp(c, async (access) => {
      const requested = Number(c.req.query("version"));
      const version =
        Number.isInteger(requested) && requested > 0
          ? requested
          : (
              await deps.prisma.page.findFirst({
                where: { id: access.pageId, userId: access.actor.userId },
                select: { currentVersion: true },
              })
            )?.currentVersion;
      if (!version) throw new IsolationError();
      const image = await getPageImage(deps, access.actor, {
        pageId: access.pageId,
        version,
        imageId: c.req.param("imageId"),
      });
      return c.json(image, 200, PAGE_APP_HEADERS);
    }),
  );

  app.put(`${PAGE_APP_API_PATH}/state`, (c) =>
    withApp(c, async (access) => {
      const body = PageAppStateBodySchema.safeParse(
        await jsonBody(c, PAGE_STATE_MAX_BYTES + SMALL_BODY_BYTES),
      );
      if (!body.success) return c.json({ error: "Invalid values" }, 400, PAGE_APP_HEADERS);
      return c.json(
        await savePageReaderState(deps.prisma, access.actor, access.pageId, body.data.values),
        200,
        PAGE_APP_HEADERS,
      );
    }),
  );

  app.post(`${PAGE_APP_API_PATH}/source`, (c) =>
    withApp(c, async (access) => {
      const body = PageAppSourceBodySchema.safeParse(await jsonBody(c, SMALL_BODY_BYTES));
      if (!body.success) return c.json({ error: "Invalid source" }, 400, PAGE_APP_HEADERS);
      try {
        // The app's owner is the viewer: their apps, their rules, only this app's page.
        const reading = await pageSourceReader(deps)(access.actor, {
          ...body.data,
          pageId: access.pageId,
        });
        return c.json(reading, 200, PAGE_APP_HEADERS);
      } catch (error) {
        // A reading that could not be had is an answer, with a code and no detail.
        if (error instanceof ClientError)
          return c.json({ error: pageSourceErrorOf(error.code) }, 200, PAGE_APP_HEADERS);
        throw error;
      }
    }),
  );

  app.post(`${PAGE_APP_API_PATH}/collection/read`, (c) =>
    withApp(c, async (access) => {
      const body = PageAppCollectionReadBodySchema.safeParse(await jsonBody(c, SMALL_BODY_BYTES));
      if (!body.success) return c.json({ error: "Invalid list" }, 400, PAGE_APP_HEADERS);
      const input = { ...body.data, pageId: access.pageId };
      return c.json(await pageCollections(deps).read(access.actor, input), 200, PAGE_APP_HEADERS);
    }),
  );

  app.post(`${PAGE_APP_API_PATH}/collection/write`, (c) =>
    withApp(c, async (access) => {
      const body = PageAppCollectionWriteBodySchema.safeParse(await jsonBody(c, RECORD_BODY_BYTES));
      if (!body.success) return c.json({ error: "Invalid change" }, 400, PAGE_APP_HEADERS);
      const input = { ...body.data, pageId: access.pageId };
      return c.json(await pageCollections(deps).write(access.actor, input), 200, PAGE_APP_HEADERS);
    }),
  );

  /**
   * The signals of one live source of the app's page, for the app's owner alone: a content-free
   * tick at the interval the page declares, and a heartbeat in between. The app reads the source
   * again through `/source` on each tick. A source that is not live is refused before the stream.
   */
  app.post(`${PAGE_APP_API_PATH}/source/follow`, (c) =>
    withApp(c, async (access, stillAuthorized) => {
      const body = PageAppSourceBodySchema.safeParse(await jsonBody(c, SMALL_BODY_BYTES));
      if (!body.success) return c.json({ error: "Invalid source" }, 400, PAGE_APP_HEADERS);
      const input = { ...body.data, pageId: access.pageId };
      const binding = storedPageBinding(deps.prisma);
      await pageSourceTickSeconds(binding, access.actor, input);
      const frames = withHeartbeats({ signal: c.req.raw.signal, stillAuthorized }, (signal) =>
        followPageSource(binding, access.actor, input, signal),
      );
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          // Each step reads as the app's owner, like the first.
          const next = await runAsTenant(access.actor, () => frames.next());
          if (next.done) return controller.close();
          const frame = next.value === HEARTBEAT ? { type: "heartbeat" } : next.value;
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
        },
        async cancel() {
          await frames.return(undefined);
        },
      });
      return new Response(stream, {
        headers: {
          ...PAGE_APP_HEADERS,
          "content-type": "text/event-stream; charset=utf-8",
          connection: "keep-alive",
        },
      });
    }),
  );

  app.put(`${PAGE_APP_API_PATH}/abilities`, (c) =>
    withApp(c, async (access) => {
      const body = PageAppAbilitiesBodySchema.safeParse(await jsonBody(c, SMALL_BODY_BYTES));
      if (!body.success) return c.json({ error: "Invalid abilities" }, 400, PAGE_APP_HEADERS);
      const approved = await setPageAppAbilities(deps.prisma, access.appId, body.data.abilities);
      return c.json({ approved }, 200, PAGE_APP_HEADERS);
    }),
  );

  app.post(`${PAGE_APP_API_PATH}/ask`, (c) =>
    withApp(c, async (access, stillAuthorized) => {
      const body = PageAskInputSchema.safeParse(await jsonBody(c, PAGE_ASK_BODY_BYTES));
      if (!body.success) return c.json({ error: "Invalid question" }, 400, PAGE_APP_HEADERS);
      if (!access.abilities.includes("ask"))
        return c.json({ error: "Asking is not allowed for this app" }, 403, PAGE_APP_HEADERS);
      // Read before the response starts, so a refusal is still an HTTP error.
      const events = askFromPage(
        deps,
        access.actor,
        { ...body.data, pageId: access.pageId },
        c.req.raw.signal,
        // An uninstall, or its owner leaving, ends a question still running.
        stillAuthorized,
      );
      const first = await events.next();
      const encoder = new TextEncoder();
      const line = (event: PageAskEvent) => encoder.encode(`${JSON.stringify(event)}\n`);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          if (!first.done) controller.enqueue(line(first.value));
          if (first.done) controller.close();
        },
        async pull(controller) {
          // Each step of the question's stream reads as the app's owner, like the first.
          const next = await runAsTenant(access.actor, () => events.next());
          if (next.done) controller.close();
          else controller.enqueue(line(next.value));
        },
        async cancel() {
          await events.return(undefined);
        },
      });
      return new Response(stream, {
        headers: { ...PAGE_APP_HEADERS, "content-type": "application/x-ndjson; charset=utf-8" },
      });
    }),
  );

  app.delete(PAGE_APP_API_PATH, (c) =>
    withApp(c, async (access) => {
      await revokePageAppToken(deps.prisma, access.appId);
      return c.json({ ok: true }, 200, PAGE_APP_HEADERS);
    }),
  );

  app.get(`${PAGE_APP_API_PATH}/changes`, (c) =>
    withApp(c, async (access, stillAuthorized) => {
      const follow = deps.events.followSpaceChanges;
      if (!follow) return c.json({ error: "Not found" }, 404, PAGE_APP_HEADERS);
      const ended = c.req.raw.signal;
      if (ended.aborted) return new Response(null, { status: 499, headers: PAGE_APP_HEADERS });
      const stop = new AbortController();
      const onEnded = () => stop.abort();
      ended.addEventListener("abort", onEnded, { once: true });
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          const send = (text: string) => {
            if (!stop.signal.aborted) controller.enqueue(encoder.encode(text));
          };
          const close = () => {
            ended.removeEventListener("abort", onEnded);
            if (stop.signal.aborted) return;
            stop.abort();
            controller.close();
          };
          void bestEffort(
            "page app change stream",
            (async () => {
              try {
                // The owner's signal covers all their pages; only this page's changes go out.
                // Read before the opening signal, so a change after it still differs.
                let seen = await pageAppVersion(deps.prisma, access);
                // A reconnect is the catch-up, so every stream opens with a signal.
                send("data: changed\n\n");
                for await (const _ of follow(pageChangesScope(access.actor.userId), stop.signal)) {
                  const now = await pageAppVersion(deps.prisma, access);
                  if (now === seen) continue;
                  seen = now;
                  send("data: changed\n\n");
                }
              } finally {
                // A failed subscription ends the stream, so the app reconnects and catches up.
                close();
              }
            })(),
          );
          // Lists change apart from the page; an app that knows lists reads them again.
          void bestEffort(
            "page app list changes",
            (async () => {
              for await (const kind of follow(access.actor.spaceId, stop.signal))
                if (kind === "collections") send("data: collections\n\n");
            })(),
          );
          void bestEffort(
            "page app change heartbeat",
            (async () => {
              try {
                while (!stop.signal.aborted) {
                  await abortableDelay(HEARTBEAT_MS, stop.signal);
                  if (stop.signal.aborted) return;
                  // An uninstall ends the stream within a heartbeat.
                  if (!(await stillAuthorized())) return;
                  send(": heartbeat\n\n");
                }
              } finally {
                close();
              }
            })(),
          );
        },
        cancel() {
          ended.removeEventListener("abort", onEnded);
          stop.abort();
        },
      });
      return new Response(body, {
        headers: {
          ...PAGE_APP_HEADERS,
          "content-type": "text/event-stream; charset=utf-8",
          connection: "keep-alive",
        },
      });
    }),
  );
}
