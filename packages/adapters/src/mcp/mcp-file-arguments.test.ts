import { expect, it, vi } from "vitest";
import { FILE_ARGUMENTS } from "./mcp-connector.tool-definition.js";
import { resolveFileArguments } from "./mcp-file-arguments.js";

const bytes = new TextEncoder().encode("invoice bytes that are long enough to redact");
const read = async () => ({ name: "invoice.pdf", mimeType: "application/pdf", content: bytes });
const encoded = Buffer.from(bytes).toString("base64");

it("passes a plain call through untouched, even when a string looks like a path", async () => {
  const args = { path: "/Invoices/invoice.pdf", content: "Downloads/invoice.pdf" };
  expect(await resolveFileArguments(args, undefined)).toEqual({ args, files: [] });
});

it("treats an empty list as no attachment", async () => {
  const args = { content: "plain text" };
  expect(await resolveFileArguments({ ...args, [FILE_ARGUMENTS]: [] }, undefined)).toEqual({
    args,
    files: [],
  });
});

it("sends the file's base64 in place of its path and keeps the other arguments", async () => {
  expect(
    await resolveFileArguments(
      { path: "/Invoices/invoice.pdf", content: "invoice.pdf", [FILE_ARGUMENTS]: ["content"] },
      read,
    ),
  ).toEqual({ args: { path: "/Invoices/invoice.pdf", content: encoded }, files: [encoded] });
});

it.each([
  ["no computer", ["content"], undefined, "no computer is configured"],
  ["an argument without a path", ["path"], read, "path must be set to the path of a file"],
  ["a non-string argument", ["count"], read, "count must be set to the path of a file"],
  ["a malformed list", { content: "a.pdf" }, read, "must be set to the path of a file"],
])("refuses %s", async (_, names, reader, message) => {
  await expect(
    resolveFileArguments({ content: "a.pdf", count: 2, [FILE_ARGUMENTS]: names }, reader),
  ).rejects.toThrow(message);
});

it("reads a file named twice once", async () => {
  const reader = vi.fn(read);
  await resolveFileArguments(
    { content: "invoice.pdf", [FILE_ARGUMENTS]: ["content", "content"] },
    reader,
  );
  expect(reader).toHaveBeenCalledTimes(1);
});
