import { describe, expect, it } from "vitest";
import { UsageListInputSchema, UsageListSchema } from "./usage.js";

describe("usage list contract", () => {
  it("defaults the page size and bounds it", () => {
    expect(UsageListInputSchema.parse({})).toEqual({ limit: 100 });
    expect(UsageListInputSchema.parse({ limit: 200 }).limit).toBe(200);
    expect(() => UsageListInputSchema.parse({ limit: 0 })).toThrow();
    expect(() => UsageListInputSchema.parse({ limit: 201 })).toThrow();
  });

  it("carries the last row's keyset as the next cursor", () => {
    const parsed = UsageListSchema.parse({
      items: [],
      nextCursor: { createdAt: "2026-12-20T10:00:00.000Z", id: "usage-fixture" },
    });
    expect(parsed.nextCursor?.id).toBe("usage-fixture");
    expect(UsageListSchema.parse({ items: [], nextCursor: null }).nextCursor).toBeNull();
  });
});
