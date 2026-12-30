import { mkdirSync, mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { TransferFiles } from "./transfer-files.js";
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
});
