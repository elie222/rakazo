import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { Hono } from "hono";
import { expect, it, vi } from "vitest";
import { mountArtifactContentRoute } from "./artifact-content-route.js";

const actor: Actor = {
  userId: "user-1",
  spaceId: "space-1",
  email: "owner@example.com",
  isDeploymentOwner: false,
};

const row = {
  id: "art-1",
  spaceId: "space-1",
  botId: "bot-1",
  groupId: null,
  storageKey: "object:abc",
  name: 'clip".mp4\r\n',
  mimeType: "video/mp4",
  size: 4,
};

function appFor(options?: { row?: typeof row | null; open?: () => AsyncGenerator<Uint8Array> }) {
  const bytes = new Uint8Array([1, 2, 3, 4]);
  const open = vi.fn(
    options?.open ??
      async function* () {
        yield bytes;
      },
  );
  const app = new Hono();
  mountArtifactContentRoute(app, {
    prisma: {
      artifact: {
        findFirst: vi.fn(async () => (options?.row === undefined ? row : options.row)),
      },
    } as unknown as Pick<PrismaClient, "artifact">,
    artifacts: { open, get: vi.fn() } as never,
    sessionActor: async (request) => (request.headers.get("x-test-user") === "no" ? null : actor),
    env: { webOrigin: "https://app.example" } as never,
  });
  return { app, open };
}

it("streams a member's file and keeps the download name inside the header", async () => {
  const { app, open } = appFor();
  const response = await app.request("/api/artifacts/art-1/content?botId=bot-1", {
    headers: { "x-rakazo-space-id": "space-1" },
  });
  expect(response.status).toBe(200);
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]));
  expect(response.headers.get("content-type")).toBe("application/octet-stream");
  const disposition = response.headers.get("content-disposition") ?? "";
  expect(disposition).not.toMatch(/[\r\n]/);
  expect(disposition).toContain("filename*=UTF-8''");
  expect(open).toHaveBeenCalledOnce();
});

it("refuses a cookie download that names no space, and a missing session", async () => {
  const { app } = appFor();
  expect(
    (
      await app.request("/api/artifacts/art-1/content?botId=bot-1", {
        headers: { cookie: "session=1" },
      })
    ).status,
  ).toBe(403);
  expect(
    (
      await app.request("/api/artifacts/art-1/content?botId=bot-1", {
        headers: { "x-rakazo-space-id": "space-1", "x-test-user": "no" },
      })
    ).status,
  ).toBe(401);
});

it("does not read a screenshot or a file from another space", async () => {
  const hidden = appFor({ row: { ...row, mimeType: "image/png;profile=step-screenshot" } });
  expect((await hidden.app.request("/api/artifacts/art-1/content?botId=bot-1")).status).toBe(404);
  expect(hidden.open).not.toHaveBeenCalled();
  const missing = appFor({ row: null });
  expect((await missing.app.request("/api/artifacts/art-1/content?botId=bot-1")).status).toBe(404);
  expect(missing.open).not.toHaveBeenCalled();
});
