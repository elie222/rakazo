import { describe, expect, it, vi } from "vitest";
import { readImageInput } from "./image-input.js";

const PNG = Buffer.from("\x89PNG\r\n\x1a\nrest", "latin1");
const dataUrl = (bytes: Uint8Array, type = "image/png") =>
  `data:${type};base64,${Buffer.from(bytes).toString("base64")}`;
const publicHost = async () => [{ address: "93.184.215.14", family: 4 }];

describe("readImageInput", () => {
  it("types an image by its bytes, not by what the data URL declares", async () => {
    await expect(readImageInput(dataUrl(PNG, "image/jpg"))).resolves.toEqual({
      mimeType: "image/png",
      contentBase64: PNG.toString("base64"),
    });
    await expect(
      readImageInput(dataUrl(Buffer.from("<svg/>"), "image/svg+xml")),
    ).rejects.toMatchObject({ kind: "BAD_REQUEST", message: expect.stringContaining("JPEG") });
  });

  it("refuses broken or oversized data URLs as the caller's mistake", async () => {
    for (const url of ["data:image/png;base64,***", "data:image/png;base64,", dataUrl(PNG)])
      await expect(readImageInput(url, 4)).rejects.toMatchObject({ kind: "BAD_REQUEST" });
  });

  it("fetches a public HTTPS image", async () => {
    const fetch = vi.fn(
      async () => new Response(PNG, { headers: { "content-type": "text/html" } }),
    );
    await expect(
      readImageInput("https://images.example.test/a", undefined, {
        fetch,
        resolveHostname: publicHost,
      }),
    ).resolves.toMatchObject({ mimeType: "image/png" });
  });

  it("never reaches a private, plain HTTP, other-port or redirected address", async () => {
    const fetch = vi.fn(
      async () => new Response(null, { status: 302, headers: { location: "http://127.0.0.1/a" } }),
    );
    const refused = async (url: string, resolveHostname = publicHost) =>
      expect(readImageInput(url, undefined, { fetch, resolveHostname })).rejects.toMatchObject({
        kind: "BAD_REQUEST",
      });
    await refused("http://images.example.test/a");
    await refused("file:///etc/passwd");
    await refused("https://169.254.169.254/latest");
    await refused("https://images.example.test:8443/a");
    await refused("https://internal.example.test/a", async () => [
      { address: "10.0.0.5", family: 4 },
    ]);
    expect(fetch).not.toHaveBeenCalled();
    await refused("https://images.example.test/a");
    fetch.mockImplementation(async () =>
      Response.redirect("http://images.example.test:443/a.png", 302),
    );
    await refused("https://images.example.test/b");
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
