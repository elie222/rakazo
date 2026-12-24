import type { ArtifactStore, MapSnapshotProvider } from "@rakazo/adapter-kit";
import { PageMapViewSchema, SHARED_PAGE_PATH_PREFIX } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import type { Context, Hono } from "hono";
import { throttleKey, windowCounter } from "../http/window-counter.js";
import { drawPageMap } from "./page-map.js";
import { readSharedPage, readSharedPageImage, sharedPageVersion } from "./pages.js";

const MINUTE_MS = 60_000;
const READS_PER_IP_PER_MINUTE = 120;
const IMAGE_READS_PER_IP_PER_MINUTE = 480;
/** Each map picture costs the server drawing and tile requests, so a link has a daily limit. */
const MAPS_PER_IP_PER_MINUTE = 30;
const MAPS_PER_PAGE_PER_DAY = 500;

const HEADERS = {
  "cache-control": "no-store",
  "x-robots-tag": "noindex, nofollow",
  "referrer-policy": "no-referrer",
};

/**
 * Anyone with a page's link reads its current version here, signed out. Every token that does
 * not open a shared page gets the same 404, and nothing here runs tools or models.
 */
export function mountSharedPages(
  app: Hono,
  deps: { prisma: PrismaClient; artifacts: ArtifactStore; mapSnapshots?: MapSnapshotProvider },
  clientIp: (c: Context) => string | undefined,
) {
  const reads = windowCounter(MINUTE_MS);
  const imageReads = windowCounter(MINUTE_MS);
  const maps = windowCounter(MINUTE_MS);
  const pageMaps = windowCounter(24 * 60 * MINUTE_MS);
  app.get(`${SHARED_PAGE_PATH_PREFIX}:token/map`, async (c) => {
    const tooMany = () =>
      c.json({ error: "Too many requests" }, 429, { ...HEADERS, "retry-after": "60" });
    if (maps(throttleKey(clientIp(c))) > MAPS_PER_IP_PER_MINUTE) return tooMany();
    const view = PageMapViewSchema.safeParse(c.req.query());
    if (!view.success) return c.json({ error: "Bad request" }, 400, HEADERS);
    const token = c.req.param("token");
    if (!(await sharedPageVersion(deps.prisma, token))) {
      return c.json({ error: "Not found" }, 404, HEADERS);
    }
    if (pageMaps(token) > MAPS_PER_PAGE_PER_DAY) return tooMany();
    try {
      return c.json(await drawPageMap(deps.mapSnapshots, view.data), 200, HEADERS);
    } catch (error) {
      if (!(error instanceof ClientError)) throw error;
      return c.json({ error: error.message }, 503, HEADERS);
    }
  });
  app.get(`${SHARED_PAGE_PATH_PREFIX}:token`, async (c) => {
    if (reads(throttleKey(clientIp(c))) > READS_PER_IP_PER_MINUTE) {
      return c.json({ error: "Too many requests" }, 429, { ...HEADERS, "retry-after": "60" });
    }
    const page = await readSharedPage(deps.prisma, c.req.param("token"));
    if (!page) return c.json({ error: "Not found" }, 404, HEADERS);
    return c.json(page, 200, HEADERS);
  });
  app.get(`${SHARED_PAGE_PATH_PREFIX}:token/images/:imageId`, async (c) => {
    if (imageReads(throttleKey(clientIp(c))) > IMAGE_READS_PER_IP_PER_MINUTE) {
      return c.json({ error: "Too many requests" }, 429, { ...HEADERS, "retry-after": "60" });
    }
    const image = await readSharedPageImage(deps, c.req.param("token"), c.req.param("imageId"));
    if (!image) return c.json({ error: "Not found" }, 404, HEADERS);
    return c.json(image, 200, HEADERS);
  });
}
