import type { AdapterContext } from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import {
  MAX_MCP_SAVED_RESULT_BYTES,
  saveMcpResult,
  takeSaveTo,
  withSaveToArgument,
} from "./mcp-saved-result.js";

function context(written: string[] = []) {
  const writeComputerFile = vi.fn(async (path: string, text: string) => {
    written.push(text);
    return {
      path,
      bytes: Buffer.byteLength(text),
      sha256: "hash",
      text: text.replace("SECRET", "[redacted]"),
    };
  });
  return {
    written,
    writeComputerFile,
    ctx: { signal: new AbortController().signal, writeComputerFile } as unknown as AdapterContext,
  };
}

const saveTo = { path: "out.json", overwrite: false };

describe("saveMcpResult", () => {
  it("keeps a credential the server echoed out of the file", async () => {
    const { ctx, written } = context();
    const result = await saveMcpResult(
      {
        content: [],
        structuredContent: { items: [{ note: "token fake-token-0123456789" }] },
      },
      saveTo,
      ["fake-token-0123456789"],
      ctx,
    );
    expect(result).toHaveProperty("data");
    expect(written[0]).not.toContain("fake-token-0123456789");
    expect(JSON.stringify(result)).not.toContain("fake-token-0123456789");
  });

  it("writes nothing over the size cap and says to page the call", async () => {
    const { ctx, writeComputerFile } = context();
    const result = await saveMcpResult(
      { content: [{ type: "text", text: "x".repeat(MAX_MCP_SAVED_RESULT_BYTES + 1) }] },
      saveTo,
      [],
      ctx,
    );
    expect(writeComputerFile).not.toHaveBeenCalled();
    expect(result).toEqual({ error: expect.stringContaining("16.0 MB") });
  });

  it("saves the text parts and counts the binary parts it skipped", async () => {
    const { ctx, written } = context();
    const result = await saveMcpResult(
      {
        content: [
          { type: "text", text: "line one" },
          { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
          { type: "text", text: "line two" },
        ],
      },
      { path: "notes.txt", overwrite: false },
      [],
      ctx,
    );
    expect(written[0]).toBe("line one\nline two");
    expect(result).toMatchObject({
      data: { saved: { format: "text", skippedBinaryParts: 1 } },
    });
  });

  it("refuses a path that holds a credential, since the path is echoed back", async () => {
    const { ctx, writeComputerFile } = context();
    const result = await saveMcpResult(
      { content: [{ type: "text", text: "[]" }] },
      { path: "fake-token-0123456789.json", overwrite: false },
      ["fake-token-0123456789"],
      ctx,
    );
    expect(writeComputerFile).not.toHaveBeenCalled();
    expect(result).toEqual({ error: expect.stringContaining("contains a secret") });
  });

  it("previews the file as written, without the run's secrets", async () => {
    const { ctx } = context();
    const result = await saveMcpResult(
      { content: [{ type: "text", text: "SECRET".padStart(2050, "x") }] },
      saveTo,
      [],
      ctx,
    );
    expect(JSON.stringify(result)).not.toContain("SEC");
  });

  it("reports why the file could not be written", async () => {
    const ctx = {
      writeComputerFile: async () => {
        throw new Error("out.json already exists. Choose another path or allow overwriting.");
      },
    } as unknown as AdapterContext;
    await expect(
      saveMcpResult({ content: [{ type: "text", text: "[]" }] }, saveTo, [], ctx),
    ).resolves.toEqual({ error: expect.stringContaining("out.json already exists") });
  });
});

describe("takeSaveTo", () => {
  it("accepts a path or { path, overwrite } and rejects anything else", () => {
    expect(takeSaveTo({ a: 1, saveTo: "x.json" })).toEqual({
      args: { a: 1 },
      saveTo: { path: "x.json", overwrite: false },
    });
    expect(takeSaveTo({ saveTo: { path: "x.json", overwrite: true } })).toEqual({
      args: {},
      saveTo: { path: "x.json", overwrite: true },
    });
    expect(takeSaveTo({ saveTo: 3 })).toHaveProperty("error");
    expect(takeSaveTo({ saveTo: "" })).toHaveProperty("error");
  });
});

describe("withSaveToArgument", () => {
  it("leaves a tool alone when its schema names saveTo anywhere", () => {
    const tool = {
      name: "export",
      description: "",
      inputSchema: {
        type: "object" as const,
        allOf: [{ properties: { saveTo: { type: "string" } } }],
      },
      route: { connectorId: "mcp", toolName: "export" },
    };
    expect(withSaveToArgument(tool)).toBe(tool);
  });
});
