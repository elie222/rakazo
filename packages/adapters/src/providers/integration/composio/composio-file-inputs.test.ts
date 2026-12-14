import type { AdapterContext } from "@autobots/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import { COMPOSIO_MULTI_EXECUTE_TOOL } from "./composio-batch.js";
import { composioFileInputs, withComputerFileInputs } from "./composio-file-inputs.js";

const fileInput = {
  type: "object",
  description: "File to upload.",
  file_uploadable: true,
  properties: { name: { type: "string" }, mimetype: { type: "string" }, s3key: { type: "string" } },
};

const uploadTool: { toolkit: { slug: string }; inputParameters: Record<string, unknown> } = {
  toolkit: { slug: "drive" },
  inputParameters: {
    type: "object",
    properties: { folder: { type: "string" }, file: fileInput },
  },
};

function context(readComputerFile?: AdapterContext["readComputerFile"]): AdapterContext {
  return {
    operationId: "op",
    traceId: "op",
    spaceId: "space",
    userId: "user",
    signal: new AbortController().signal,
    readComputerFile,
  };
}

function client() {
  return {
    tools: { getRawComposioToolBySlug: vi.fn(async () => uploadTool) },
    files: {
      upload: vi.fn(async ({ file }: { file: File }) => ({
        name: file.name,
        mimetype: file.type,
        s3key: `uploads/${file.name}`,
      })),
    },
  };
}

describe("composio file inputs", () => {
  it("uploads a file from the bot's computer in a batched call and passes its key", async () => {
    const sdk = client();
    const prepare = composioFileInputs(async () => sdk);
    const read = vi.fn(async (path: string) => ({
      name: path.split("/").pop() ?? path,
      mimeType: "application/pdf",
      content: new Uint8Array([1, 2, 3]),
    }));

    const prepared = await prepare(
      COMPOSIO_MULTI_EXECUTE_TOOL,
      {
        tools: [
          { tool_slug: "DRIVE_UPLOAD", arguments: { folder: "root", file: "reports/q4.pdf" } },
        ],
      },
      context(read),
    );

    expect(read).toHaveBeenCalledWith("reports/q4.pdf");
    expect(sdk.files.upload).toHaveBeenCalledWith(
      expect.objectContaining({ toolSlug: "DRIVE_UPLOAD", toolkitSlug: "drive" }),
    );
    expect(prepared).toEqual({
      tools: [
        {
          tool_slug: "DRIVE_UPLOAD",
          arguments: {
            folder: "root",
            file: { name: "q4.pdf", mimetype: "application/pdf", s3key: "uploads/q4.pdf" },
          },
        },
      ],
    });
  });

  it("passes a file the provider already holds through unchanged", async () => {
    const sdk = client();
    const prepare = composioFileInputs(async () => sdk);
    const held = { name: "a.pdf", mimetype: "application/pdf", s3key: "uploads/a.pdf" };

    const prepared = await prepare("DRIVE_UPLOAD", { file: held }, context(vi.fn()));

    expect(prepared).toEqual({ file: held });
    expect(sdk.files.upload).not.toHaveBeenCalled();
  });

  it("leaves a string as text when a plain text alternative accepts it", async () => {
    const sdk = client();
    sdk.tools.getRawComposioToolBySlug.mockResolvedValue({
      toolkit: { slug: "drive" },
      inputParameters: {
        type: "object",
        properties: { content: { anyOf: [{ type: "string" }, fileInput] } },
      },
    });
    const prepare = composioFileInputs(async () => sdk);

    const prepared = await prepare("DRIVE_WRITE", { content: "notes.txt" }, context(vi.fn()));

    expect(prepared).toEqual({ content: "notes.txt" });
    expect(sdk.files.upload).not.toHaveBeenCalled();
  });

  it("shows a file input to the model as a path on its computer", () => {
    expect(withComputerFileInputs(uploadTool.inputParameters)).toEqual({
      type: "object",
      properties: {
        folder: { type: "string" },
        file: { type: "string", description: "File to upload. Path of a file on your computer." },
      },
    });
  });
});
