import { afterEach, describe, expect, it, vi } from "vitest";
import { uploadArtifactFile } from "./artifact-open";

describe("uploadArtifactFile", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("omits expectedThreadId from the query string when undefined", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL) => Response.json({ id: "art-1" }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      uploadArtifactFile(
        { botId: "bot-1" },
        new Blob(["hello"]),
        {
          name: "note.txt",
          mimeType: "text/plain",
          clientNonce: "nonce-1",
          expectedThreadId: undefined,
        },
        null,
      ),
    ).resolves.toEqual({ id: "art-1" });

    const requestedUrl = String(fetchMock.mock.calls[0]?.[0]);
    expect(requestedUrl).not.toContain("expectedThreadId");
  });
});
