import { describe, expect, it } from "vitest";
import { appContract } from "../rpc/app-contract.js";
import { MEMORY_DOCUMENT_CONTENT_MAX_LENGTH, MEMORY_DOCUMENT_SAVE_CEILING } from "./bot-memory.js";

describe("memory document content bound", () => {
  const update = appContract.memory.update["~orpc"].inputSchema!;
  const base = { documentId: "document-1" };

  it("accepts an oversized note up to the absolute ceiling so it can be shrunk", () => {
    // The normal save cap is enforced in the handler against growth; the schema only
    // refuses content past the absolute ceiling nobody can shrink their way back from.
    expect(
      update.safeParse({
        ...base,
        content: "x".repeat(MEMORY_DOCUMENT_CONTENT_MAX_LENGTH + 1),
      }).success,
    ).toBe(true);
    expect(
      update.safeParse({ ...base, content: "x".repeat(MEMORY_DOCUMENT_SAVE_CEILING) }).success,
    ).toBe(true);
    expect(
      update.safeParse({ ...base, content: "x".repeat(MEMORY_DOCUMENT_SAVE_CEILING + 1) }).success,
    ).toBe(false);
  });
});
