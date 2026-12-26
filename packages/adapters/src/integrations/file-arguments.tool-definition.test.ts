import { expect, it } from "vitest";
import {
  FILE_ARGUMENTS,
  fileArgumentNames,
  withFileArguments,
} from "./file-arguments.tool-definition.js";

it("offers file attachment only on a tool with a string argument, and never over its own", () => {
  const withString = { type: "object" as const, properties: { content: { type: "string" } } };
  const offered = withFileArguments(withString).properties as Record<string, unknown>;
  expect(Object.keys(offered)).toEqual(["content", FILE_ARGUMENTS]);
  const noString = { type: "object" as const, properties: { count: { type: "number" } } };
  expect(withFileArguments(noString)).toBe(noString);
  expect(withFileArguments({ type: "object" })).toEqual({ type: "object" });
  const own = { type: "object" as const, properties: { [FILE_ARGUMENTS]: { type: "string" } } };
  expect(withFileArguments(own)).toBe(own);
});

it("lets the model name only the tool's string arguments", () => {
  const schema = {
    type: "object" as const,
    properties: { content: { type: "string" }, count: { type: "number" } },
    required: ["content", "count"],
  };
  expect(fileArgumentNames(schema)).toEqual(["content"]);
  const offered = withFileArguments(schema);
  expect(offered.required).toEqual(["content", "count"]);
  expect(offered.properties?.[FILE_ARGUMENTS]).toMatchObject({ items: { enum: ["content"] } });
});

it("lets a limited string argument take a path, and offers no argument with fixed values", () => {
  const encoded = { type: "string", contentEncoding: "base64", pattern: "^[A-Za-z0-9+/]*={0,2}$" };
  const schema = {
    type: "object" as const,
    properties: {
      content: encoded,
      note: { type: "string" },
      mode: { type: "string", enum: ["a"] },
    },
  };
  expect(fileArgumentNames(schema)).toEqual(["content", "note"]);
  const offered = withFileArguments(schema);
  expect(offered.properties?.content).toEqual({
    anyOf: [encoded, expect.objectContaining({ type: "string" })],
  });
  expect(offered.properties?.note).toEqual({ type: "string" });
  expect(offered.properties?.mode).toEqual({ type: "string", enum: ["a"] });
});

it.each([
  { type: ["string", "null"] },
  { anyOf: [{ type: "string" }, { type: "null" }] },
  { oneOf: [{ type: "null" }, { type: "string" }] },
])("offers an optional text argument written as %j as it is", (content) => {
  const schema = { type: "object" as const, properties: { content } };
  expect(fileArgumentNames(schema)).toEqual(["content"]);
  expect(withFileArguments(schema).properties?.content).toEqual(content);
});

it("lets a limited optional argument take a path, and offers no optional fixed values", () => {
  const limited = { anyOf: [{ type: "string", format: "byte" }, { type: "null" }] };
  const fixed = { anyOf: [{ type: "string", enum: ["a"] }, { type: "null" }] };
  const schema = { type: "object" as const, properties: { limited, fixed } };
  expect(fileArgumentNames(schema)).toEqual(["limited"]);
  expect(withFileArguments(schema).properties?.limited).toEqual({
    anyOf: [limited, expect.objectContaining({ type: "string" })],
  });
});
