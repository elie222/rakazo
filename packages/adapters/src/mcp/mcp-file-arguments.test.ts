import { SandboxFileTooLargeError } from "@rakazo/adapter-kit";
import { expect, it } from "vitest";
import { FILE_ARGUMENTS } from "./mcp-connector.tool-definition.js";
import { resolveFileArguments } from "./mcp-file-arguments.js";

const bytes = new TextEncoder().encode("invoice bytes that are long enough to redact");
const read = async () => ({ name: "invoice.pdf", mimeType: "application/pdf", content: bytes });
const encoded = Buffer.from(bytes).toString("base64");
const schema = async () => ({
  type: "object" as const,
  properties: { path: { type: "string" }, content: { type: "string" }, count: { type: "number" } },
});

it("passes a plain call through untouched, even when a string looks like a path", async () => {
  const args = { path: "/Invoices/invoice.pdf", content: "Downloads/invoice.pdf" };
  expect(await resolveFileArguments(args, undefined, schema)).toEqual({ args, secrets: [] });
});

it("sends the file's base64 as the named argument and keeps the other arguments", async () => {
  expect(
    await resolveFileArguments(
      { path: "/Invoices/invoice.pdf", [FILE_ARGUMENTS]: { content: "invoice.pdf" } },
      read,
      schema,
    ),
  ).toEqual({ args: { path: "/Invoices/invoice.pdf", content: encoded }, secrets: [encoded] });
});

it("leaves an argument the server defines itself for the server", async () => {
  const args = { [FILE_ARGUMENTS]: { content: "invoice.pdf" } };
  const own = async () => ({
    type: "object" as const,
    properties: { [FILE_ARGUMENTS]: { type: "object" }, content: { type: "string" } },
  });
  expect(await resolveFileArguments(args, read, own)).toEqual({ args, secrets: [] });
});

it.each([
  ["no computer", { content: "a.pdf" }, undefined, "no computer is configured"],
  ["a value and a file", { content: "a.pdf" }, read, "set as a value and as a file"],
  ["a non-path", { path: 3 }, read, "must map argument names"],
  ["an empty map", {}, read, "must map argument names"],
  ["a non-string argument", { count: "a.pdf" }, read, "not a string argument"],
  ["an undeclared argument", { nope: "a.pdf" }, read, "not a string argument"],
])("refuses %s before reading or calling the server", async (_, files, reader, message) => {
  const result = await resolveFileArguments(
    { ...(message.includes("value") ? { content: "x" } : {}), [FILE_ARGUMENTS]: files },
    reader,
    schema,
  );
  expect(result).toMatchObject({ error: expect.stringContaining(message) });
});

it("names the file when it is missing or too large", async () => {
  const fail = (error: Error) => async () => {
    throw error;
  };
  expect(
    await resolveFileArguments(
      { [FILE_ARGUMENTS]: { content: "a.pdf" } },
      fail(new Error("a.pdf was not found on your computer or could not be read")),
      schema,
    ),
  ).toEqual({
    error:
      "Could not attach a.pdf as content: a.pdf was not found on your computer or could not be read",
  });
  expect(
    await resolveFileArguments(
      { [FILE_ARGUMENTS]: { content: "big.bin" } },
      fail(new SandboxFileTooLargeError(50)),
      schema,
    ),
  ).toEqual({ error: "Could not attach big.bin as content: computer file exceeds 50 bytes" });
});
