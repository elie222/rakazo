import type { ArtifactStore, MapSnapshotProvider } from "@rakazo/adapter-kit";
import { SHARED_PAGE_PATH_PREFIX } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { mountSharedPages } from "./shared-pages.js";

const token = "a".repeat(43);
const view = "lat=1&lng=2&zoom=12&width=640&height=360&theme=light";

function serve(visibility: "link" | "private") {
  const prisma = {
    page: {
      findUnique: async () => ({ id: "page", visibility, currentVersion: 1, shareSecretId: "s" }),
    },
    pageVersion: { findUnique: async () => ({ id: "version" }) },
  } as unknown as PrismaClient;
  let drawn = 0;
  const mapSnapshots: MapSnapshotProvider = {
    snapshot: async () => {
      drawn += 1;
      return { svg: "<svg/>", attribution: "Fake Maps" };
    },
  };
  const app = new Hono();
  let ip = 0;
  // A new address each time, so only the page's own cap can apply.
  mountSharedPages(app, { prisma, artifacts: {} as ArtifactStore, mapSnapshots }, () => {
    ip += 1;
    return `10.0.${Math.floor(ip / 250)}.${ip % 250}`;
  });
  const map = (query = view) => app.request(`${SHARED_PAGE_PATH_PREFIX}${token}/map?${query}`);
  return { map, drawn: () => drawn };
}

describe("shared page maps", () => {
  it("draws only bounded views of a linked page, up to the page's daily cap", async () => {
    expect((await serve("private").map()).status).toBe(404);
    const { map, drawn } = serve("link");
    expect((await map(view.replace("width=640", "width=4000"))).status).toBe(400);
    expect(await (await map()).json()).toEqual({
      image: "data:image/svg+xml,%3Csvg%2F%3E",
      attribution: "Fake Maps",
    });
    for (let count = 1; count < 500; count += 1) await map();
    expect((await map()).status).toBe(429);
    expect(drawn()).toBe(500);
  });
});
