import { mkdirSync, mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { assertBundleObjectKey, TransferFiles } from "./transfer-files.js";
import { TransferError } from "./transfer-selection.js";

describe("Space transfer storage preflight", () => {
  it("rejects a local artifact when it stops the scan first", () => {
    const files = new TransferFiles(".");
    expect(() => files.add("artifacts", { id: "file", storageKey: "local" })).toThrow(
      TransferError,
    );
    expect(() => files.add("artifacts", { id: "file", storageKey: "local" })).toThrow("file");
  });

  it("distinguishes an unused home from one that must move off disk", async () => {
    using data = mkdtempDisposableSync(join(tmpdir(), "transfer-"));
    const files = new TransferFiles(data.path);
    const computer = { id: "pc", homeKey: "home" };
    files.add("computers", computer);
    await expect(files.resolve(undefined)).resolves.toEqual({ keys: [], missing: [] });
    mkdirSync(join(data.path, "homes", computer.homeKey), { recursive: true });
    expect(() => files.add("computers", computer)).toThrow(TransferError);
    expect(() => files.add("computers", computer)).toThrow(computer.id);
  });

  it("rejects a saved home with no configured store", async () => {
    const files = new TransferFiles(".");
    files.add("computers", { homeStorageId: "saved" });
    await expect(files.resolve(undefined)).rejects.toThrow(TransferError);
  });

  describe("bundle object keys", () => {
    const spaceId = "0f8fad5b-d9cb-469f-a165-70867728950e";
    const storageId = "0123456789abcdef0123456789abcdef";
    const allowed = { spaceIds: new Set([spaceId]), homeStorageIds: new Set([storageId]) };

    it("accepts the artifacts and home versions the export writes", () => {
      expect(() =>
        assertBundleObjectKey(`artifacts/${spaceId}/0f8fad5b-d9cb-469f-a165-70867728950e`, allowed),
      ).not.toThrow();
      expect(() => assertBundleObjectKey(`homes/${storageId}/2`, allowed)).not.toThrow();
      expect(() =>
        assertBundleObjectKey(
          `homes/${storageId}/blocks/rev-1-0123456789abcdef0123456789abcdef/0f8fad5b-d9cb-469f-a165-70867728950e`,
          allowed,
        ),
      ).not.toThrow();
    });

    it("rejects keys outside the transferred Spaces, other storages and traversal", () => {
      for (const key of [
        "config/production",
        `artifacts/${spaceId}/../../config`,
        `artifacts/${spaceId}/not-a-uuid`,
        "artifacts/0f8fad5b-d9cb-469f-a165-70867728950f/0f8fad5b-d9cb-469f-a165-70867728950e",
        `homes/${"f".repeat(32)}/1`,
        `homes/${storageId}/../other`,
        `homes/${storageId}/evil\\path`,
        "",
      ])
        expect(() => assertBundleObjectKey(key, allowed), key).toThrow(TransferError);
    });
  });
});
