import { mkdirSync, mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { TransferFiles } from "./transfer-files.js";

const migration =
  /object storage.*shared-storage artifacts.*home-storage migrate.*docs\/self-host-space-transfer\.md/s;

describe("Space transfer storage preflight", () => {
  it("gives both migration steps even when a local artifact stops the scan first", () => {
    const files = new TransferFiles(".");
    expect(() => files.add("artifacts", { id: "file", storageKey: "local" })).toThrow(migration);
  });

  it("distinguishes an unused home from one that must move off disk", async () => {
    using data = mkdtempDisposableSync(join(tmpdir(), "transfer-"));
    const files = new TransferFiles(data.path);
    const computer = { id: "pc", homeKey: "home" };
    files.add("computers", computer);
    await expect(files.resolve(undefined)).resolves.toEqual({ keys: [], missing: [] });
    mkdirSync(join(data.path, "homes", computer.homeKey), { recursive: true });
    expect(() => files.add("computers", computer)).toThrow(migration);
  });

  it("explains the prerequisites when a saved home has no configured store", async () => {
    const files = new TransferFiles(".");
    files.add("computers", { homeStorageId: "saved" });
    await expect(files.resolve(undefined)).rejects.toThrow(migration);
  });
});
