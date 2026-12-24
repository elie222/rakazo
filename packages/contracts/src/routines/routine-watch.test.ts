import { describe, expect, it } from "vitest";
import { ProductItemSchema } from "../threads/message-blocks.js";
import {
  isRoutineWatchHttpsUrl,
  McpRoutineEventSchema,
  RESTOCK_VARIANT_MAX,
  RestockObservationSchema,
  RoutineWatchSchema,
  RoutineWatchStateSchema,
} from "./routine-watch.js";

describe("watch intervals", () => {
  it.each([
    { kind: "files", paths: ["inbox"] },
    { kind: "command", command: "echo changed" },
    { kind: "tool", tool: "read_changes" },
    { kind: "http", url: "https://example.com/status" },
  ])("requires at least five minutes for $kind", (watch) => {
    expect(RoutineWatchSchema.safeParse({ ...watch, everyMinutes: 4 }).success).toBe(false);
    expect(RoutineWatchSchema.safeParse({ ...watch, everyMinutes: 5 }).success).toBe(true);
    expect(RoutineWatchSchema.parse(watch).everyMinutes).toBe(15);
  });
});

describe("HTTP watches", () => {
  it.each([
    undefined,
    "",
    "not a url",
    "http://example.com/status",
    "file:///etc/passwd",
    "https://user:password@example.com/status",
    "https://example.com:8443/status",
    "https://example.com/status#fragment",
  ])("refuses an unsupported destination %s", (url) => {
    expect(RoutineWatchSchema.safeParse({ kind: "http", url }).success).toBe(false);
    expect(RoutineWatchSchema.safeParse({ kind: "restock", url }).success).toBe(false);
  });

  it("accepts a public HTTPS status endpoint and tracked fields", () => {
    expect(
      RoutineWatchSchema.parse({
        kind: "http",
        url: " https://example.com/status?filter=ready ",
        track: ["id", "updatedAt"],
      }),
    ).toMatchObject({
      kind: "http",
      url: "https://example.com/status?filter=ready",
      track: ["id", "updatedAt"],
    });
  });
});

describe("isRoutineWatchHttpsUrl", () => {
  it.each([
    ["https://shop.example.com/item?b=1", true],
    ["http://shop.example.com/item", false],
    ["https://user:pass@shop.example.com/item", false],
    ["https://shop.example.com:8443/item", false],
    ["https://shop.example.com/item#top", false],
    ["not a url", false],
  ])("decides %s as every URL watch kind does", (url, allowed) => {
    expect(isRoutineWatchHttpsUrl(url)).toBe(allowed);
    for (const kind of ["http", "restock", "webpage"])
      expect(RoutineWatchSchema.safeParse({ kind, url }).success).toBe(allowed);
  });
});

describe("restock watches", () => {
  it("takes a product page and an optional variant", () => {
    expect(
      RoutineWatchSchema.parse({
        kind: "restock",
        url: "https://shop.example.com/item",
        variant: " Blue / M ",
      }),
    ).toMatchObject({ kind: "restock", url: "https://shop.example.com/item", variant: "Blue / M" });
  });

  it("compares no tracked fields", () => {
    const watch = { kind: "restock", url: "https://shop.example.com/item", track: ["id"] };
    expect(RoutineWatchSchema.safeParse(watch).success).toBe(false);
  });

  it("bounds a restock variant the same way in the watch and in what a check saw", () => {
    const watch = { kind: "restock", url: "https://shop.example.com/item" };
    const longest = "x".repeat(RESTOCK_VARIANT_MAX);
    expect(RoutineWatchSchema.safeParse({ ...watch, variant: longest }).success).toBe(true);
    expect(RoutineWatchSchema.safeParse({ ...watch, variant: `${longest}x` }).success).toBe(false);
    const seen = { availability: "unknown", variant: longest };
    expect(RestockObservationSchema.safeParse(seen).success).toBe(true);
    expect(RestockObservationSchema.safeParse({ ...seen, variant: `${longest}x` }).success).toBe(
      false,
    );
  });

  it("takes a variant only for a restock", () => {
    const watch = { kind: "http", url: "https://example.com/status", variant: "Blue" };
    expect(RoutineWatchSchema.safeParse(watch).error?.issues[0]?.path).toEqual(["variant"]);
  });

  it("keeps the last observed stock in the watch state", () => {
    const restock = { availability: "unknown", lastKnownAvailability: "unavailable" };
    const state = {
      checkedAt: "x",
      outcome: "unchanged",
      fingerprint: null,
      detail: null,
      restock,
    };
    expect(RoutineWatchStateSchema.parse(state).restock).toEqual(restock);
    expect(
      RoutineWatchStateSchema.safeParse({ ...state, restock: { availability: "soon" } }).success,
    ).toBe(false);
  });
});

describe("web page watches", () => {
  it.each([
    ["track", ["price"]],
    ["variant", "Blue"],
  ])("takes no %s", (field, value) => {
    const watch = { kind: "webpage", url: "https://example.com/news", [field]: value };
    expect(RoutineWatchSchema.safeParse(watch).error?.issues.map((issue) => issue.path)).toEqual([
      [field],
    ]);
  });
});

describe("product cards", () => {
  it("can mark an item sold out with the variant shown", () => {
    const item = { title: "Shoe", images: ["https://shop.example.com/a.png"] };
    expect(ProductItemSchema.parse({ ...item, inStock: false, variant: " 42 " })).toMatchObject({
      inStock: false,
      variant: "42",
    });
    expect(ProductItemSchema.safeParse({ ...item, variant: " " }).success).toBe(false);
  });
});

describe("MCP event arguments", () => {
  const event = { serverId: "server-1", name: "build.completed" };

  it("rejects deeply nested arguments", () => {
    const nested = Array.from({ length: 40 }).reduce<unknown>((child) => [child], "ready");
    expect(McpRoutineEventSchema.safeParse({ ...event, arguments: { nested } }).success).toBe(
      false,
    );
  });

  it("measures the JSON limit in UTF-8 bytes", () => {
    const limit = McpRoutineEventSchema.safeParse({
      ...event,
      arguments: { label: "é".repeat(8_192) },
    });
    expect(limit.success).toBe(false);
  });
});
