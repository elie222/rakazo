import { ClientError } from "@rakazo/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { uploadArtifactFile } from "./artifact-open";

afterEach(() => {
  vi.unstubAllGlobals();
});

function answer(status: number, body: unknown) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify(body), { status })),
  );
  return uploadArtifactFile(
    { botId: "bot" },
    new Blob(["x"]),
    { name: "notes.txt", mimeType: "text/plain", clientNonce: "nonce" },
    null,
  );
}

describe("uploadArtifactFile", () => {
  it("reads a refused upload back as the client error the route answered with", async () => {
    const refused = answer(409, { error: "This chat moved." });
    await expect(refused).rejects.toBeInstanceOf(ClientError);
    await expect(refused).rejects.toMatchObject({ kind: "CONFLICT", message: "This chat moved." });
  });

  it("keeps a server failure an ordinary error", async () => {
    const failed = answer(500, { error: "boom" });
    await expect(failed).rejects.not.toBeInstanceOf(ClientError);
  });
});
