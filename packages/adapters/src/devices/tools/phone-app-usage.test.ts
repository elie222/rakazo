import type { PrismaClient } from "@autobots/db";
import { describe, expect, it } from "vitest";
import { resolvePhoneTarget } from "./phone-app-usage.js";
import { NO_GRANTED_PHONE } from "./phone-app-usage.prompt.js";

function prismaWith(phones: { id: string; name: string }[]) {
  return { userDevice: { findMany: async () => phones } } as unknown as PrismaClient;
}

describe("resolvePhoneTarget", () => {
  const pixel = { id: "phone-1", name: "Pixel 9" };
  const tablet = { id: "phone-2", name: "Galaxy Tab" };

  it("needs a granted phone", async () => {
    expect(await resolvePhoneTarget(prismaWith([]), "user", undefined)).toEqual({
      error: NO_GRANTED_PHONE,
    });
  });

  it("uses the only granted phone when none is named", async () => {
    expect(await resolvePhoneTarget(prismaWith([pixel]), "user", undefined)).toEqual({
      deviceId: pixel.id,
    });
  });

  it("matches a named phone by id or name, ignoring case", async () => {
    const prisma = prismaWith([pixel, tablet]);
    expect(await resolvePhoneTarget(prisma, "user", "pixel 9")).toEqual({ deviceId: pixel.id });
    expect(await resolvePhoneTarget(prisma, "user", tablet.id)).toEqual({ deviceId: tablet.id });
  });

  it("asks which phone instead of guessing", async () => {
    const prisma = prismaWith([pixel, tablet]);
    for (const requested of [undefined, "laptop"]) {
      const resolved = await resolvePhoneTarget(prisma, "user", requested);
      expect(resolved).not.toHaveProperty("deviceId");
      expect(JSON.stringify(resolved)).toContain(pixel.id);
    }
  });
});
