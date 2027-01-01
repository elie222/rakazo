import { describe, expect, it } from "vitest";
import type { ArtifactUploadSource, ArtifactUploadTransport } from "./artifact-upload.js";
import { uploadArtifactBytes } from "./artifact-upload.js";

const MIB = 1024 * 1024;
const meta = { name: "quarter report.pdf", mimeType: "application/pdf", clientNonce: "nonce-1" };

/** Stands for a file of `size` bytes; a slice names its borders instead of holding them. */
const source = (size: number): ArtifactUploadSource => ({
  size,
  slice: (start, end) => `${start}-${end}`,
});

type Sent = { method: string; path: string; headers: Record<string, string>; body: unknown };

/** A server that accepts every request, except the parts `fails` says to refuse. */
function server(fails: (partNumber: number, attempt: number) => boolean = () => false) {
  const sent: Sent[] = [];
  const attempts = new Map<number, number>();
  const transport: ArtifactUploadTransport = {
    async send(path, init) {
      sent.push({ path, ...init });
      if (path === "/api/artifacts/uploads")
        return Response.json({
          uploadId: "up-1",
          uploadToken: "token",
          chunkSize: 16 * MIB,
          partCount: 4,
        });
      const partNumber = Number(path.match(/\/parts\/(\d+)$/)?.[1]);
      if (!partNumber) return Response.json({ id: "artifact-1" });
      const attempt = (attempts.get(partNumber) ?? 0) + 1;
      attempts.set(partNumber, attempt);
      return fails(partNumber, attempt)
        ? new Response(null, { status: 502 })
        : Response.json({ partNumber, receipt: `receipt-${partNumber}` });
    },
    async read(response) {
      if (!response.ok) throw new Error(`refused ${response.status}`);
      return response.json();
    },
    bestEffort: (_operation, work) => work,
  };
  return { sent, transport };
}

const requests = (sent: Sent[]) => sent.map(({ method, path }) => `${method} ${path}`);

describe("uploadArtifactBytes", () => {
  it("sends a file of up to 50 MiB in one request", async () => {
    const { sent, transport } = server();
    await expect(
      uploadArtifactBytes({ botId: "bot-1" }, source(50 * MIB), meta, transport),
    ).resolves.toEqual({ id: "artifact-1" });
    expect(sent).toEqual([
      {
        method: "POST",
        path: "/api/artifacts?botId=bot-1&mimeType=application%2Fpdf&clientNonce=nonce-1",
        headers: {
          "content-type": "application/octet-stream",
          "x-rakazo-file-name": "quarter%20report.pdf",
        },
        body: `0-${50 * MIB}`,
      },
    ]);
  });

  it("sends a larger file in parts, trying a failed part once more", async () => {
    const { sent, transport } = server((partNumber, attempt) => partNumber === 2 && attempt === 1);
    await expect(
      uploadArtifactBytes({ groupId: "group-1" }, source(51 * MIB), meta, transport),
    ).resolves.toEqual({ id: "artifact-1" });
    expect(requests(sent)).toEqual([
      "POST /api/artifacts/uploads",
      "PUT /api/artifacts/uploads/up-1/parts/1",
      "PUT /api/artifacts/uploads/up-1/parts/2",
      "PUT /api/artifacts/uploads/up-1/parts/2",
      "PUT /api/artifacts/uploads/up-1/parts/3",
      "PUT /api/artifacts/uploads/up-1/parts/4",
      "POST /api/artifacts/uploads/up-1/complete",
    ]);
    expect(JSON.parse(String(sent[0]!.body))).toEqual({
      groupId: "group-1",
      ...meta,
      size: 51 * MIB,
    });
    expect(sent[5]!.body).toBe(`${48 * MIB}-${51 * MIB}`);
    expect(JSON.parse(String(sent.at(-1)!.body)).parts).toEqual(
      [1, 2, 3, 4].map((partNumber) => ({ partNumber, receipt: `receipt-${partNumber}` })),
    );
  });

  it("removes the stored parts when a part fails twice", async () => {
    const { sent, transport } = server((partNumber) => partNumber === 2);
    await expect(
      uploadArtifactBytes({ botId: "bot-1" }, source(51 * MIB), meta, transport),
    ).rejects.toThrow("refused 502");
    expect(requests(sent).at(-1)).toBe("DELETE /api/artifacts/uploads/up-1");
    expect(sent.at(-1)!.headers["x-rakazo-upload-token"]).toBe("token");
    expect(JSON.parse(String(sent.at(-1)!.body))).toEqual({ receipts: ["receipt-1"] });
  });
});
