import * as z from "zod";

// Keep room for the standard request headers and for authentication.
const MAX_ROUTING_HEADERS = 32;
const MAX_ROUTING_HEADER_BYTES = 8 * 1024;
const MAX_ROUTING_HEADER_LINE_BYTES = 4 * 1024;

const headerName = z.string().regex(/^[!#$%&'*+.^_`|~0-9a-z-]+$/i);
const headerTypes = z.enum(["integer", "string", "boolean"]);
type HeaderParam = { path: string[]; header: string; type: z.infer<typeof headerTypes> };

const properties = z.object({ properties: z.record(z.string(), z.unknown()).optional() });
const annotation = z.object({
  "x-mcp-header": headerName,
  type: headerTypes,
});
const schemaChildren = [
  "not",
  "if",
  "then",
  "else",
  "items",
  "contains",
  "propertyNames",
  "additionalProperties",
  "unevaluatedItems",
  "unevaluatedProperties",
  "additionalItems",
];
const schemaLists = ["allOf", "anyOf", "oneOf", "prefixItems"];
const schemaMaps = [
  "$defs",
  "definitions",
  "patternProperties",
  "dependentSchemas",
  "dependencies",
];

/** Null means the descriptor cannot be used with Streamable HTTP. */
export function eventHeaderParams(schema: unknown): HeaderParam[] | null {
  const params: HeaderParam[] = [];
  const names = new Set<string>();
  let headerBytes = 0;
  const pending: Array<{ value: unknown; path: string[] | null }> = [{ value: schema, path: [] }];
  while (pending.length) {
    const { value, path } = pending.pop()!;
    if (path && path.length > 64) return null;
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    if (Object.hasOwn(value, "x-mcp-header")) {
      const parsed = annotation.safeParse(value);
      if (!path?.length || !parsed.success) return null;
      const header = `mcp-param-${parsed.data["x-mcp-header"].toLowerCase()}`;
      const bytes = header.length + 4; // colon, space, and CRLF
      headerBytes += bytes;
      if (
        names.has(header) ||
        names.size >= MAX_ROUTING_HEADERS ||
        bytes > MAX_ROUTING_HEADER_LINE_BYTES ||
        headerBytes > MAX_ROUTING_HEADER_BYTES
      )
        return null;
      names.add(header);
      params.push({ path, header, type: parsed.data.type });
    }
    const children = properties.safeParse(value).data?.properties;
    for (const [key, child] of Object.entries(children ?? {})) {
      pending.push({ value: child, path: path ? [...path, key] : null });
    }
    const node = value as Record<string, unknown>;
    for (const key of [...schemaChildren, ...schemaLists, ...schemaMaps]) {
      const child = node[key];
      if (!child || typeof child !== "object") continue;
      const branches = Array.isArray(child)
        ? child
        : schemaMaps.includes(key)
          ? Object.values(child)
          : [child];
      for (const branch of branches) pending.push({ value: branch, path: null });
    }
  }
  return params;
}

export function encodeMcpHeader(value: string): string {
  const sentinel = value.startsWith("=?base64?") && value.endsWith("?=");
  if (sentinel || value.trim() !== value || /[^ -~]/.test(value)) {
    return `=?base64?${Buffer.from(value).toString("base64")}?=`;
  }
  return value;
}

export function eventArgumentHeaders(params: HeaderParam[], args: Record<string, unknown>) {
  const headers: Record<string, string> = {};
  let headerBytes = 0;
  for (const { header, path, type } of params) {
    let value: unknown = args;
    for (const key of path) {
      value =
        value && typeof value === "object" && Object.hasOwn(value, key)
          ? (value as Record<string, unknown>)[key]
          : undefined;
    }
    if (value == null) continue;
    const valid = type === "integer" ? Number.isSafeInteger(value) : typeof value === type;
    if (!valid) return null;
    const encoded = encodeMcpHeader(String(value));
    const bytes = header.length + encoded.length + 4;
    headerBytes += bytes;
    if (bytes > MAX_ROUTING_HEADER_LINE_BYTES || headerBytes > MAX_ROUTING_HEADER_BYTES)
      return null;
    headers[header] = encoded;
  }
  return headers;
}
