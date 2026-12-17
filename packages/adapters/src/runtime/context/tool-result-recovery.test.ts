import { deflateSync, crc32 } from "node:zlib";
import { describe, expect, it } from "vitest";
import { ToolImageRecovery, ToolResultRecovery } from "./tool-result-recovery.js";

describe("connector result retention limits", () => {
  it("counts the per-result limit in UTF-8 bytes", () => {
    const recovery = new ToolResultRecovery();
    const text = "🧪".repeat(250_001);
    recovery.offer("large", text);
    expect(recovery.notice("large", text)).toBeUndefined();
  });

  it("keeps outstanding references when the attempt reaches the retention limit", () => {
    const recovery = new ToolResultRecovery();
    const text = "🧪".repeat(250_000);
    for (const callId of ["one", "two", "three", "four", "over-budget"]) {
      recovery.offer(callId, text);
      recovery.notice(callId, text);
    }
    expect(recovery.notice("one")).toBeDefined();
    expect(recovery.notice("four")).toBeDefined();
    expect(recovery.notice("over-budget")).toBeUndefined();
  });

  it("saves room for shortened results when many earlier results fit", () => {
    const recovery = new ToolResultRecovery();
    const small = "x".repeat(10_000);
    for (let call = 0; call < 400; call++) recovery.offer(String(call), small);
    const long = "🧪".repeat(250_000);
    recovery.offer("long", long);
    expect(recovery.notice("long", long)).toBeDefined();
  });
});

it("lets the bot recover from an offset beyond the retained text", () => {
  const recovery = new ToolResultRecovery();
  const text = "Comment evidence. ".repeat(100);
  recovery.offer("comment", text);
  const notice = recovery.notice("comment", text);
  const id = /id "([^"]+)"/.exec(notice ?? "")?.[1];
  expect(id).toBeDefined();
  expect(JSON.parse(recovery.read({ id, offset: text.length + 1 })).error).toContain(
    "Invalid offset",
  );
  expect(JSON.parse(recovery.read({ id })).text).toBe(text);
});

describe("recovery across runtime restoration", () => {
  it("preserves recovery IDs and text across serialization", () => {
    const original = new ToolResultRecovery();
    const text = "Independent evidence. ".repeat(100);
    original.offer("call", text);
    const notice = original.notice("call", text);
    const id = /id "([^"]+)"/.exec(notice ?? "")?.[1];

    expect(id).toBeDefined();

    const restored = new ToolResultRecovery(
      [],
      JSON.parse(JSON.stringify(original.snapshot())),
    );

    expect(JSON.parse(restored.read({ id })).text).toBe(text);
  });

  it("enforces the retention budget across restored attempts", () => {
    const original = new ToolResultRecovery();
    const text = "x".repeat(1_000_000);

    for (const callId of ["one", "two", "three", "four"]) {
      original.offer(callId, text);
      expect(original.notice(callId, text)).toBeDefined();
    }

    const restored = new ToolResultRecovery([], original.snapshot());
    restored.offer("five", text);

    expect(restored.notice("five", text)).toBeUndefined();
    expect(restored.snapshot().entries).toHaveLength(4);
  });

  it("ignores malformed and oversized restored entries", () => {
    const restored = new ToolResultRecovery([], {
      version: 1,
      entries: [
        { id: "invalid", text: "invalid identifier" },
        { id: "abcdefghijkl", text: "x".repeat(1_000_001) },
        { id: "mnopqrstuvwx", text: "valid evidence" },
      ],
    });

    expect(restored.snapshot().entries).toEqual([
      { id: "mnopqrstuvwx", text: "valid evidence" },
    ]);
  });
});

describe("restored recovery source isolation", () => {
  it("only restores evidence from available sources", () => {
    const original = new ToolResultRecovery();
    const allowed = "a".repeat(64);
    const removed = "b".repeat(64);
    const text = "Independent evidence. ".repeat(100);

    original.offer("allowed", text, allowed);
    original.notice("allowed", text);

    original.offer("removed", text, removed);
    original.notice("removed", text);

    original.offer("unbound", text);
    original.notice("unbound", text);

    const restored = new ToolResultRecovery(
      [],
      original.snapshot(),
      new Set([allowed]),
    );

    expect(restored.snapshot().entries).toEqual(
      original.snapshot().entries.filter((entry) => entry.source === allowed),
    );
  });

  it("rejects all saved evidence when no sources remain available", () => {
    const original = new ToolResultRecovery();
    const text = "Independent evidence. ".repeat(100);

    original.offer("call", text, "a".repeat(64));
    original.notice("call", text);

    const restored = new ToolResultRecovery(
      [],
      original.snapshot(),
      new Set(),
    );

    expect(restored.snapshot().entries).toEqual([]);
  });
});


describe("independent visual evidence recovery", () => {
  const source = "a".repeat(64);
  const otherSource = "b".repeat(64);
  const image = {
    type: "image" as const,
    mimeType: "image/png",
    data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  };

  it("preserves redacted provenance across restoration", () => {
    const recovery = new ToolResultRecovery(["fixture-secret"]);
    const provenance = recovery.imageProvenance(
      "fixture_read",
      { slice: 42, credential: "fixture-secret" },
      2,
    );

    const id = recovery.images.retain(image, source, provenance);
    expect(id).toBeDefined();

    const serialized = JSON.stringify(recovery.images.snapshot());
    expect(serialized).not.toContain("fixture-secret");

    const restored = new ToolImageRecovery(
      JSON.parse(serialized),
      new Set([source]),
    );

    const catalog = JSON.parse(restored.catalog());
    expect(catalog.images[0]).toMatchObject({
      id,
      provenance: {
        tool: "fixture_read",
        imageIndex: 2,
      },
    });
    expect(catalog.images[0].provenance.arguments).toContain('"slice":42');
    expect(restored.read(id!)).toEqual(image);
  });

  it("paginates the image catalog without exceeding its byte budget", () => {
    const recovery = new ToolImageRecovery();

    for (let i = 0; i < 40; i++) {
      const distinctSource = i.toString(16).padStart(64, "0");
      expect(recovery.retain(image, distinctSource, {
        tool: "fixture_read",
        arguments: JSON.stringify({ index: i, query: "x".repeat(450) }),
        imageIndex: 1,
      })).toBeDefined();
    }

    const ids = new Set<string>();
    let offset = 0;

    for (let pageNumber = 0; pageNumber < 40; pageNumber++) {
      const text = recovery.catalog(offset);
      expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(4096);

      const page = JSON.parse(text);
      expect(page.images.length).toBeGreaterThan(0);

      for (const entry of page.images) {
        expect(ids.has(entry.id)).toBe(false);
        ids.add(entry.id);
      }

      if (page.nextOffset === undefined) break;
      expect(page.nextOffset).toBeGreaterThan(offset);
      offset = page.nextOffset;
    }

    expect(ids.size).toBe(40);
  });

  it("preserves image bytes and recovery IDs across restoration", () => {
    const original = new ToolImageRecovery();
    const id = original.retain(image, source)!;
    expect(id).toBeDefined();

    const restored = new ToolImageRecovery(
      JSON.parse(JSON.stringify(original.snapshot())),
      new Set([source]),
    );

    expect(restored.read(id)).toEqual(image);
    expect(restored.retain(image, source)).toBe(id);
  });

  it("deduplicates identical evidence from the same source", () => {
    const recovery = new ToolImageRecovery();
    const id = recovery.retain(image, source);
    expect(recovery.retain(image, source)).toBe(id);
    expect(recovery.snapshot().entries).toHaveLength(1);
  });

  it("keeps evidence from different sources isolated", () => {
    const recovery = new ToolImageRecovery();
    const first = recovery.retain(image, source)!;
    const second = recovery.retain(image, otherSource)!;

    expect(first).not.toBe(second);

    const restored = new ToolImageRecovery(
      recovery.snapshot(),
      new Set([source]),
    );

    expect(restored.read(first)).toEqual(image);
    expect(restored.read(second)).toBeUndefined();
  });

  it("rejects malformed or oversized encoded images", () => {
    const recovery = new ToolImageRecovery();

    expect(recovery.retain({
      ...image,
      data: "invalid!",
    }, source)).toBeUndefined();

    expect(recovery.retain({
      ...image,
      data: "A".repeat(8 * 1024 * 1024 + 4),
    }, source)).toBeUndefined();

    expect(recovery.snapshot().entries).toHaveLength(0);
  });

  it("does not evict existing references when retention is exhausted", () => {
    const recovery = new ToolImageRecovery();
    const first = recovery.retain(image, source)!;

    function chunk(type: string, data: Buffer): Buffer {
      const name = Buffer.from(type);
      const length = Buffer.alloc(4);
      length.writeUInt32BE(data.length);
      const checksum = Buffer.alloc(4);
      checksum.writeUInt32BE(crc32(Buffer.concat([name, data])));
      return Buffer.concat([length, name, data, checksum]);
    }

    const width = 1280;
    const height = 1280;
    const header = Buffer.alloc(13);
    header.writeUInt32BE(width, 0);
    header.writeUInt32BE(height, 4);
    header[8] = 8;
    header[9] = 2;

    let accepted = 0;
    let rejected = 0;

    for (let i = 0; i < 12; i++) {
      const pixels = Buffer.alloc((width * 3 + 1) * height);
      pixels[1] = i;

      const png = Buffer.concat([
        Buffer.from("89504e470d0a1a0a", "hex"),
        chunk("IHDR", header),
        chunk("IDAT", deflateSync(pixels, { level: 0 })),
        chunk("IEND", Buffer.alloc(0)),
      ]);

      const candidate = {
        ...image,
        data: png.toString("base64"),
      };

      // Establish that each image fits individually.
      expect(new ToolImageRecovery().retain(candidate, source)).toBeDefined();

      if (recovery.retain(candidate, source)) accepted++;
      else rejected++;
    }

    expect(accepted).toBeGreaterThan(0);
    expect(rejected).toBeGreaterThan(0);
    expect(accepted + rejected).toBe(12);
    expect(recovery.snapshot().entries).toHaveLength(accepted + 1);
    expect(recovery.read(first)).toEqual(image);

    const restored = new ToolImageRecovery(recovery.snapshot());
    expect(restored.read(first)).toEqual(image);
    expect(restored.snapshot()).toEqual(recovery.snapshot());
  });
});
