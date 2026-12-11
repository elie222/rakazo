import { ClientError } from "@rakazo/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { uploadArtifactFile } from "./artifact-open";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("uploadArtifactFile", () => {
  it("forwards expectedUserId and surfaces 4xx refusals as ClientError", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: "You're signed in to a different account now." }), {
          status: 403,
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const req = uploadArtifactFile(
      { botId: "bot-1" },
      new Blob(["hi"], { type: "text/plain" }),
      {
        name: "note.txt",
        mimeType: "text/plain",
        clientNonce: "nonce-1",
        expectedThreadId: "thread-1",
        expectedUserId: "user-1",
      },
      null,
    );

    await expect(req).rejects.toBeInstanceOf(ClientError);
    await expect(req).rejects.toMatchObject({
      kind: "FORBIDDEN",
      message: "You're signed in to a different account now.",
    });
    const [url] = fetchMock.mock.calls[0] as unknown as [string];
    expect(url).toContain("expectedUserId=user-1");
    expect(url).toContain("expectedThreadId=thread-1");
  });
});
