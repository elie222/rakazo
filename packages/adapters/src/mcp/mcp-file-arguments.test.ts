import type { ComputerFile } from "@rakazo/adapter-kit";
import { COMPUTER_FILE_MAX_BYTES, SandboxFileTooLargeError } from "@rakazo/adapter-kit";
import { expect, it, vi } from "vitest";
import { requestArguments, takeFileArguments } from "../integrations/file-arguments.js";
import { FILE_ARGUMENTS } from "../integrations/file-arguments.tool-definition.js";
import { resolveFileArguments } from "./mcp-file-arguments.js";

const bytes = new TextEncoder().encode("invoice bytes that are long enough to redact");
const read = async () => ({ name: "invoice.pdf", mimeType: "application/pdf", content: bytes });
const encoded = Buffer.from(bytes).toString("base64");
const attachable = ["path", "content"];

/** What the server gets for the arguments the bot wrote. */
const resolve = async (
  args: Record<string, unknown>,
  fileArguments: string[] | undefined,
  reader: ((path: string) => Promise<ComputerFile>) | undefined,
) =>
  resolveFileArguments(
    takeFileArguments({
      tool: "write",
      args,
      executionId: "call",
      route: { connectorId: "mcp", toolName: "write", fileArguments },
    }),
    reader,
  );

it("passes a plain call through untouched, even when a string looks like a path", async () => {
  const args = { path: "/Invoices/invoice.pdf", content: "Downloads/invoice.pdf" };
  expect(await resolve(args, attachable, undefined)).toEqual({ args, secrets: [] });
});

it("treats an empty list as no attachment", async () => {
  const args = { content: "plain text" };
  expect(await resolve({ ...args, [FILE_ARGUMENTS]: [] }, attachable, undefined)).toEqual({
    args,
    secrets: [],
  });
});

it("sends the file's base64 in place of its path and keeps the other arguments", async () => {
  expect(
    await resolve(
      { path: "/Invoices/invoice.pdf", content: "invoice.pdf", [FILE_ARGUMENTS]: ["content"] },
      attachable,
      read,
    ),
  ).toEqual({ args: { path: "/Invoices/invoice.pdf", content: encoded }, secrets: [encoded] });
});

it("leaves the argument for the server on a tool that was not offered it", async () => {
  const args = { content: "invoice.pdf", [FILE_ARGUMENTS]: ["content"] };
  const reader = vi.fn(read);
  expect(await resolve(args, undefined, reader)).toEqual({ args, secrets: [] });
  expect(reader).not.toHaveBeenCalled();
});

it("takes the list out once and gives back the call as the bot wrote it", () => {
  const args = { content: "a.pdf", [FILE_ARGUMENTS]: ["content"] };
  const route = { connectorId: "mcp", toolName: "write", fileArguments: attachable };
  const taken = takeFileArguments({ tool: "write", args, executionId: "call", route });
  expect(taken).toMatchObject({ args: { content: "a.pdf" }, fileArguments: ["content"] });
  expect(taken.args).not.toHaveProperty(FILE_ARGUMENTS);
  expect(takeFileArguments(taken)).toBe(taken);
  expect(requestArguments(taken.args, taken.fileArguments)).toEqual(args);
});

it.each([
  ["no computer", ["content"], undefined, "no computer is configured"],
  ["an argument without a path", ["path"], read, "must be set to the path of a file"],
  ["a non-list", { content: "a.pdf" }, read, "must list the arguments"],
  ["a non-string argument", ["count"], read, "not a string argument"],
  ["an undeclared argument", ["nope"], read, "not a string argument"],
])("refuses %s before reading or calling the server", async (_, files, reader, message) => {
  await expect(
    resolve(
      { content: "a.pdf", count: "a.pdf", nope: "a.pdf", [FILE_ARGUMENTS]: files },
      attachable,
      reader,
    ),
  ).rejects.toThrow(message);
});

it("names the file when it is missing or too large", async () => {
  const fail = (error: Error) => async () => {
    throw error;
  };
  await expect(
    resolve(
      { content: "a.pdf", [FILE_ARGUMENTS]: ["content"] },
      attachable,
      fail(new Error("a.pdf was not found on your computer or could not be read")),
    ),
  ).rejects.toThrow(
    "Could not attach a.pdf as content: a.pdf was not found on your computer or could not be read",
  );
  await expect(
    resolve(
      { content: "big.bin", [FILE_ARGUMENTS]: ["content"] },
      attachable,
      fail(new SandboxFileTooLargeError(50)),
    ),
  ).rejects.toThrow("Could not attach big.bin as content: computer file exceeds 50 bytes");
});

it("stops reading once the attached files pass the size limit together", async () => {
  const half = new Uint8Array(COMPUTER_FILE_MAX_BYTES / 2 + 1);
  const reader = vi.fn(async () => ({ name: "a.bin", mimeType: "", content: half }));
  await expect(
    resolve(
      {
        path: "a.bin",
        content: "b.bin",
        title: "c.bin",
        [FILE_ARGUMENTS]: [...attachable, "title"],
      },
      [...attachable, "title"],
      reader,
    ),
  ).rejects.toThrow(
    `Could not attach b.bin as content: the attached files exceed ${COMPUTER_FILE_MAX_BYTES} bytes together`,
  );
  expect(reader).toHaveBeenCalledTimes(2);
});
