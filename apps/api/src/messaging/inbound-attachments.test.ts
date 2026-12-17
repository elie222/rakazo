import { StorageFullError } from "@rakazo/core";
import { describe, expect, it } from "vitest";
import { storeInboundAttachments } from "./inbound-attachments.js";

const owner = { spaceId: "space", userId: "user", botId: "bot" };
const attachments = [
  { name: "a.png", mimeType: "image/png", fetch: async () => new Uint8Array([1]) },
  { name: "b.png", mimeType: "image/png", fetch: async () => new Uint8Array([1]) },
];

describe("inbound attachments at the storage limit", () => {
  it("keeps the message and marks a file that was not saved because storage is full", async () => {
    const { stored, unavailable } = await storeInboundAttachments(
      async ({ attachment }) => {
        if (attachment.name === "b.png") throw new StorageFullError(100, 100);
        return { id: "artifact", name: attachment.name, mimeType: "image/png", size: 1 };
      },
      owner,
      attachments,
      { clientNonce: (index) => `nonce-${index}`, limit: 4 },
    );
    expect(stored.map((file) => file.artifact.name)).toEqual(["a.png"]);
    expect(unavailable).toEqual(["[file: b.png (not saved: storage is full)]"]);
  });

  it("still calls any other failure unavailable", async () => {
    const { unavailable } = await storeInboundAttachments(
      async () => {
        throw new Error("boom");
      },
      owner,
      attachments.slice(0, 1),
      { clientNonce: () => "nonce", limit: 4 },
    );
    expect(unavailable).toEqual(["[file: a.png (unavailable)]"]);
  });
});
