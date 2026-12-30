import { describe, expect, it } from "vitest";
import { ClientError } from "./client-error.js";
import { cursorCodec, keysetPage, keysetTake } from "./pagination.js";

const idCursorSchema = {
  safeParse(input: unknown) {
    if (
      typeof input === "object" &&
      input !== null &&
      "id" in input &&
      typeof input.id === "string" &&
      input.id.length > 0
    ) {
      return { success: true as const, data: { id: input.id } };
    }
    return { success: false as const };
  },
};

describe("cursorCodec", () => {
  it("round-trips JSON payloads as base64url matching Node Buffer wire format", () => {
    const codec = cursorCodec(idCursorSchema);
    const value = { id: "row-日本語-✓" };
    const encoded = codec.encode(value);
    expect(encoded).toBe(Buffer.from(JSON.stringify(value), "utf8").toString("base64url"));
    expect(codec.decode(encoded)).toEqual(value);
  });

  it("enforces an optional wire prefix", () => {
    const codec = cursorCodec(idCursorSchema, "v1.");
    const encoded = codec.encode({ id: "abc" });
    expect(encoded.startsWith("v1.")).toBe(true);
    expect(codec.decode(encoded)).toEqual({ id: "abc" });
    expect(() => codec.decode(encoded.slice(3))).toThrowError(ClientError);
    expect(() => codec.decode("v1.")).toThrowError(ClientError);
  });

  it.each(["", "not!valid!base64", "e30", "!!!", "AAAA"])(
    "throws ClientError(BAD_REQUEST) on malformed or invalid cursor %j",
    (bad) => {
      const codec = cursorCodec(idCursorSchema);
      try {
        codec.decode(bad);
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(ClientError);
        expect((error as ClientError).kind).toBe("BAD_REQUEST");
      }
    },
  );

  it("uses a custom ClientError factory when supplied", () => {
    class CustomCursorError extends ClientError {
      constructor() {
        super("BAD_REQUEST", "Custom bad cursor");
      }
    }
    const codec = cursorCodec(idCursorSchema, {
      prefix: "v2.",
      invalid: () => new CustomCursorError(),
    });
    expect(() => codec.decode("v1.abc")).toThrowError(CustomCursorError);
  });
});

describe("keysetPage", () => {
  it("returns keysetTake as limit + 1", () => {
    expect(keysetTake(30)).toBe(31);
  });

  it("slices overflow rows and emits nextCursor from the last kept item", () => {
    const page = keysetPage([{ id: "a" }, { id: "b" }, { id: "c" }], 2, (row) => row.id);
    expect(page).toEqual({ items: [{ id: "a" }, { id: "b" }], hasMore: true, nextCursor: "b" });
  });

  it("returns null nextCursor when rows fit within limit", () => {
    expect(keysetPage([{ id: "a" }, { id: "b" }], 2, (row) => row.id)).toEqual({
      items: [{ id: "a" }, { id: "b" }],
      hasMore: false,
      nextCursor: null,
    });
    expect(keysetPage([], 2, (row: { id: string }) => row.id)).toEqual({
      items: [],
      hasMore: false,
      nextCursor: null,
    });
  });

  it("supports hasMore-only pagination without toCursor", () => {
    expect(keysetPage([1, 2, 3], 2)).toEqual({ items: [1, 2], hasMore: true });
    expect(keysetPage([1, 2], 2)).toEqual({ items: [1, 2], hasMore: false });
  });
});
