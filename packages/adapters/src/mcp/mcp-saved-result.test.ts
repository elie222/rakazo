import { describe, expect, it, vi } from "vitest";
import { redactJsonText } from "../integrations/connector-safety.js";
import {
  MAX_MCP_SAVED_RESULT_BYTES,
  saveMcpResult,
  takeSaveTo,
  withSaveToArgument,
} from "./mcp-saved-result.js";

// Writes as the run's writer does: the run's secret ("SECRET") and the server's, in one pass.
function context(written: string[] = []) {
  const writeComputerFile = vi.fn(async (text: string, secrets: string[] = []) => {
    const out = redactJsonText(text, ["SECRET", ...secrets]);
    written.push(out);
    return { path: "out.json", bytes: Buffer.byteLength(out), sha256: "hash", text: out };
  });
  return { written, writeComputerFile, ctx: writeComputerFile };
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

  it("keeps a credential that JSON text escaped out of the file", async () => {
    const { ctx, written } = context();
    const text = JSON.stringify({ token: 'pa"ss' });
    await saveMcpResult({ content: [{ type: "text", text }] }, saveTo, ['pa"ss'], ctx);
    expect(written.join("")).not.toContain('pa\\"ss');
  });

  it("keeps a credential written with any JSON escape out of the file", async () => {
    const { ctx, written } = context();
    const text = '{"token":"\\u0070a\\/ss-0123456789"}';
    await saveMcpResult({ content: [{ type: "text", text }] }, saveTo, ["pa/ss-0123456789"], ctx);
    expect(JSON.parse(written[0]!)).toEqual({ token: "[redacted]" });
  });

  it("redacts each text part before joining them", async () => {
    const { ctx, written } = context();
    await saveMcpResult(
      {
        content: [
          { type: "text", text: '{"token":"\\u0070a\\/ss-0123456789"}' },
          { type: "text", text: "Done." },
        ],
      },
      saveTo,
      ["pa/ss-0123456789"],
      ctx,
    );
    expect(written[0]).toBe('{"token":"[redacted]"}\nDone.');
  });

  it("saves structured content when the JSON text holds something else", async () => {
    const { ctx, written } = context();
    await saveMcpResult(
      {
        content: [{ type: "text", text: '{"count":2}' }],
        structuredContent: { items: [1, 2] },
      },
      saveTo,
      [],
      ctx,
    );
    expect(written[0]).toBe('{"items":[1,2]}');
  });

  it("saves the server's JSON text over structured content, so large ids stay exact", async () => {
    const { ctx, written } = context();
    const text = '{"id":98765432109876543210}';
    await saveMcpResult(
      { content: [{ type: "text", text }], structuredContent: JSON.parse(text) },
      saveTo,
      [],
      ctx,
    );
    expect(written[0]).toBe(text);
  });

  it("keeps the result's log ids on the receipt", async () => {
    const { ctx } = context();
    const result = await saveMcpResult(
      { content: [], structuredContent: { items: [], logId: "log-1" } },
      saveTo,
      [],
      ctx,
    );
    expect(result).toMatchObject({ data: { logs: [{ logId: "log-1" }] } });
  });

  it("keeps a credential out of the log ids and bounds how many it keeps", async () => {
    const { ctx } = context();
    const logs = Array.from({ length: 30 }, (_, index) => ({ logId: `log-${index}` }));
    const result = await saveMcpResult(
      { content: [], structuredContent: { logs: [{ logId: "SECRET" }, ...logs] } },
      saveTo,
      ["SECRET"],
      ctx,
    );
    const kept = (result as { data: { logs: Array<{ logId: string }> } }).data.logs;
    expect(kept).toHaveLength(20);
    expect(JSON.stringify(kept)).not.toContain("SECRET");
  });

  it("reports why the file could not be written", async () => {
    const ctx = async (): Promise<never> => {
      throw new Error("The computer stopped while writing out.json.");
    };
    await expect(
      saveMcpResult({ content: [{ type: "text", text: "[]" }] }, saveTo, [], ctx),
    ).resolves.toEqual({ error: expect.stringContaining("stopped while writing out.json") });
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

  it("adds saveTo when the name only appears as a value", () => {
    const tool = {
      name: "export",
      description: "",
      inputSchema: {
        type: "object" as const,
        properties: { mode: { type: "string", enum: ["saveTo", "print"] } },
      },
      route: { connectorId: "mcp", toolName: "export" },
    };
    expect(withSaveToArgument(tool).route?.savesResult).toBe(true);
  });

  it("leaves a tool alone when saveTo would push it past the catalog's size limit", () => {
    const tool = {
      name: "export",
      description: "",
      inputSchema: {
        type: "object" as const,
        properties: { note: { type: "string", description: "x".repeat(99_900) } },
      },
      route: { connectorId: "mcp", toolName: "export" },
    };
    expect(withSaveToArgument(tool)).toBe(tool);
  });
});
