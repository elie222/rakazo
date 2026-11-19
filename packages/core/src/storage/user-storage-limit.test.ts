import { describe, expect, it } from "vitest";
import {
  StorageFullError,
  storageHasRoom,
  storageStanding,
  userStorageLimitFromEnv,
} from "./user-storage-limit.js";

const GIB = 1024 ** 3;

describe("userStorageLimitFromEnv", () => {
  it("means no limit when unset or empty", () => {
    expect(userStorageLimitFromEnv({})).toBeUndefined();
    expect(userStorageLimitFromEnv({ USER_STORAGE_LIMIT_GB: "  " })).toBeUndefined();
  });

  it("reads whole and fractional GiB", () => {
    expect(userStorageLimitFromEnv({ USER_STORAGE_LIMIT_GB: "15" })).toBe(15 * GIB);
    expect(userStorageLimitFromEnv({ USER_STORAGE_LIMIT_GB: " 0.5 " })).toBe(GIB / 2);
  });

  it.each(["0", "-1", "abc", "1e3", "15GB", "0.0000000001", "2000000"])("rejects %s", (value) => {
    expect(() => userStorageLimitFromEnv({ USER_STORAGE_LIMIT_GB: value })).toThrow(
      "USER_STORAGE_LIMIT_GB",
    );
  });
});

describe("storage math", () => {
  it("has room for anything without a limit", () => {
    expect(storageHasRoom(10 * GIB, undefined, 5 * GIB)).toBe(true);
  });

  it("allows a file that fills the limit exactly and refuses one byte more", () => {
    expect(storageHasRoom(14 * GIB, 15 * GIB, GIB)).toBe(true);
    expect(storageHasRoom(14 * GIB, 15 * GIB, GIB + 1)).toBe(false);
  });

  it("reports what is left and never goes negative", () => {
    expect(storageStanding(4 * GIB, 15 * GIB).remainingBytes).toBe(11 * GIB);
    expect(storageStanding(16 * GIB, 15 * GIB).remainingBytes).toBe(0);
    expect(storageStanding(4 * GIB, undefined)).toEqual({
      usedBytes: 4 * GIB,
      limitBytes: null,
      remainingBytes: null,
    });
  });
});

describe("StorageFullError", () => {
  it("is a refusal the person can act on, with the usage in words", () => {
    const error = new StorageFullError(15 * GIB, 15 * GIB);
    expect(error.kind).toBe("FORBIDDEN");
    expect(error.code).toBe("STORAGE_FULL");
    expect(error.message).toBe(
      "Storage is full: 15 GB of 15 GB used. Delete files in Artifacts to free space.",
    );
  });
});
