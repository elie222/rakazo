import type {
  ConnectorCall,
  ConnectorEvent,
  ConnectorRoute,
  ConnectorTool,
} from "@rakazo/adapter-kit";
import { isRecord } from "@rakazo/core";
import { Check, Errors } from "typebox/schema";
import { z } from "zod";
import { catalogIdForRoute } from "../approvals/approval-effect.js";
import { localSchemaReference } from "../models/endpoints/openai-tool-parameters.js";
import type { CatalogNameGroup } from "./lazy-tool-catalog.tool-definition.js";
import {
  CATALOG_EXECUTE,
  CATALOG_LOAD,
  CATALOG_SEARCH,
  fitsNameIndexBudget,
  lazyCatalogToolDefinitions,
  MAX_GROUP_LENGTH,
  MAX_QUERY_LENGTH,
  MAX_TOOL_ID_LENGTH,
  TOOL_SEARCH_LIMIT,
} from "./lazy-tool-catalog.tool-definition.js";

export {
  CATALOG_EXECUTE,
  CATALOG_LOAD,
  CATALOG_SEARCH,
  fitsNameIndexBudget,
  formatNameIndexText,
  NAME_INDEX_MAX_BYTES,
  NAME_INDEX_MAX_NAMES,
  TOOL_SEARCH_LIMIT,
} from "./lazy-tool-catalog.tool-definition.js";

export const DIRECT_TOOL_LIMIT = 20;
export const SELECTED_SCHEMA_MAX_BYTES = 100_000;
const MAX_TOOL_NAME_LENGTH = 200;
export const MAX_DESCRIPTION_LENGTH = 500;
// Loading is the step before a call, and servers put argument shapes and examples in the
// description, so a load returns it nearly whole; search hits keep the short form.
export const MAX_LOADED_DESCRIPTION_LENGTH = 20_000;

export type CatalogEntry = { id: string; tool: ConnectorTool; group: string };

export type CatalogSearchHit = {
  id: string;
  name: string;
  description: string;
  readOnly: boolean;
  inputSchema?: Record<string, unknown>;
};

export type CatalogSearchResult =
  | { tools: CatalogSearchHit[] }
  | {
      tools: CatalogSearchHit[];
      groups: Array<{ group: string; count: number }>;
      hint: string;
    }
  | { index: Array<{ group: string; names: string[] }> }
  | { groups: Array<{ group: string; count: number }>; hint: string }
  | { group: string; names: string[]; error?: string }
  | { group: string; count: number; hint: string };

export function lazyCatalogTools(
  prefix: string,
  connectorId: string,
  label: string,
  entries: CatalogEntry[] = [],
): ConnectorTool[] {
  return lazyCatalogToolDefinitions(prefix, connectorId, label, groupedNames(entries));
}

/** Saved turns may have paused on either a direct tool or a catalog wrapper. */
export function deferredCatalogTools(
  prefix: string,
  connectorId: string,
  label: string,
  resumedTools?: ConnectorTool[],
) {
  const catalog = lazyCatalogToolDefinitions(prefix, connectorId, label, [], true);
  return resumedTools && resumedTools.length <= DIRECT_TOOL_LIMIT
    ? [...catalog, ...resumedTools]
    : catalog;
}

export function isLazyCatalogControlRoute(route: ConnectorRoute | undefined): boolean {
  return Boolean(
    route &&
      !route.resourceId &&
      (route.toolName === CATALOG_SEARCH ||
        route.toolName === CATALOG_LOAD ||
        route.toolName === CATALOG_EXECUTE),
  );
}

function rawCatalogToolNameLength(tool: ConnectorTool): number {
  const resourceId = tool.route?.connectorId === "installed" ? tool.route.resourceId : undefined;
  const prefix = resourceId ? uniquifyInstalledToolName(resourceId, "") : undefined;
  return prefix && tool.name.startsWith(prefix)
    ? tool.name.length - prefix.length
    : tool.name.length;
}

export function catalogEntries(tools: ConnectorTool[]): CatalogEntry[] {
  return tools
    .map((tool) => ({ id: catalogEntryId(tool), tool, group: catalogGroupOf(tool) }))
    .filter(({ id, tool }) => {
      const rawLength = rawCatalogToolNameLength(tool);
      return (
        id.length <= MAX_TOOL_ID_LENGTH &&
        tool.name.length > 0 &&
        tool.name.length <= MAX_TOOL_ID_LENGTH &&
        rawLength > 0 &&
        rawLength <= MAX_TOOL_NAME_LENGTH
      );
    });
}

export function catalogGroupLabel(
  name: string | null | undefined,
  kind: string,
  id: string,
): string {
  const trimmed = name?.trim();
  if (trimmed) return trimmed.slice(0, MAX_GROUP_LENGTH);
  const shortId = id.slice(0, 8) || "unknown";
  return `${kind}-${shortId}`.slice(0, MAX_GROUP_LENGTH);
}

export function searchCatalog(
  catalog: CatalogEntry[],
  args: Record<string, unknown>,
  schemas: boolean | "compact" = false,
): CatalogSearchResult {
  const withSchemas = schemas === true;
  const entries = withSchemas ? catalog.filter(catalogSchemaFits) : catalog;
  // Source labels can differ only by case, so pick a source from the query as typed.
  const typedQuery = String(args.query ?? "")
    .slice(0, MAX_QUERY_LENGTH)
    .trim();
  let query = typedQuery.toLowerCase();
  let groupFilter = String(args.group ?? "")
    .slice(0, MAX_GROUP_LENGTH)
    .trim();
  // A query that is only a source name asks for that source's tools, which word search
  // would cap before the names that sort late.
  if (!groupFilter && query && !entries.some((entry) => isExactName(entry, query))) {
    if (entriesInGroup(entries, typedQuery).length > 0) {
      groupFilter = typedQuery;
      query = "";
    }
  }
  const scoped = groupFilter ? entriesInGroup(entries, groupFilter) : entries;
  const requested = Number(args.limit ?? TOOL_SEARCH_LIMIT);
  const limit = Number.isFinite(requested)
    ? Math.max(1, Math.min(TOOL_SEARCH_LIMIT, Math.trunc(requested)))
    : TOOL_SEARCH_LIMIT;

  if (withSchemas && !query) {
    const sorted = scoped.toSorted((a, b) =>
      catalogShortName(a).localeCompare(catalogShortName(b)),
    );
    return { tools: catalogSearchHits(sorted.slice(0, limit), true) };
  }
  if (!query) {
    if (groupFilter) {
      if (scoped.length === 0) {
        return {
          group: groupFilter,
          names: [],
          error:
            "Unknown or empty group. This catalog only includes the sources it lists, so a missing group does not mean a tool is unavailable elsewhere.",
        };
      }
      const group = scoped[0]!.group;
      const names = listNames(scoped);
      if (!fitsNameIndexBudget([{ group, names }])) {
        return {
          group,
          count: names.length,
          hint: "Pass query to search within this source.",
        };
      }
      return { group, names };
    }
    const grouped = groupedNames(scoped);
    if (!fitsNameIndexBudget(grouped)) {
      return {
        groups: grouped.map(({ group, names }) => ({ group, count: names.length })),
        hint: "Pass group to list names in one source.",
      };
    }
    return { index: grouped };
  }

  const ranked = rankCatalogEntries(scoped, query, limit);
  const hits = catalogSearchHits(ranked.hits, schemas);
  if (withSchemas) return { tools: hits };
  if (hits.length > 0 && ranked.complete) return { tools: hits };
  return {
    tools: hits,
    groups: groupedNames(entries).map(({ group, names }) => ({ group, count: names.length })),
    hint: "No tool in this catalog matches every word. Try other words or pass group. Built-in tools are not in this catalog, and neither are other connected apps. An empty result does not mean a tool is unavailable elsewhere.",
  };
}

function catalogSearchHits(
  entries: CatalogEntry[],
  schemas: boolean | "compact",
): CatalogSearchHit[] {
  // Save a model round trip for common calls without filling context on large catalogs.
  let remaining = 4096;
  return entries.map(({ id, tool }) => {
    const hit: CatalogSearchHit = {
      id,
      name: tool.name,
      description: tool.description.slice(0, MAX_DESCRIPTION_LENGTH),
      readOnly: tool.readOnly === true,
    };
    if (schemas === true) hit.inputSchema = tool.inputSchema;
    if (schemas === "compact") {
      const bytes = Buffer.byteLength(JSON.stringify(tool.inputSchema));
      if (bytes <= remaining) {
        hit.inputSchema = tool.inputSchema;
        remaining -= bytes;
      }
    }
    return hit;
  });
}

/** The best `limit` entries for a query; `complete` when they match every query word. */
export function rankCatalogEntries(
  entries: CatalogEntry[],
  query: string,
  limit: number,
): { hits: CatalogEntry[]; complete: boolean } {
  const words = searchWords(query);
  const score = (inside: boolean) =>
    entries.map((entry) => ({ entry, ...catalogScore(entry, query, words, inside) }));
  let scored = score(false);
  // Rank on the words that matched before the cap, so a tool that matches every word is
  // not pushed out by tools that match one word and sort earlier by name.
  let bestMatched = Math.max(0, ...scored.map(({ matched }) => matched));
  // Matches inside a word ("mail" in gmail) count only when nothing matches every word at a
  // word start; otherwise "tool_0" would also find tool_10.
  if (bestMatched < words.length) {
    scored = score(true);
    bestMatched = Math.max(0, ...scored.map(({ matched }) => matched));
  }
  const hits = scored
    .filter(({ matched }) => matched > 0 && matched === bestMatched)
    .sort(
      (left, right) =>
        right.score - left.score ||
        left.entry.tool.name.localeCompare(right.entry.tool.name) ||
        left.entry.id.localeCompare(right.entry.id),
    )
    .slice(0, limit)
    .map(({ entry }) => entry);
  return { hits, complete: bestMatched === words.length };
}

/** How well one entry matches a query, scored as rankCatalogEntries scores it. */
export function catalogEntryScore(
  entry: CatalogEntry,
  query: string,
): { matched: number; score: number } {
  const words = searchWords(query);
  const atStart = catalogScore(entry, query, words, false);
  return atStart.matched === words.length ? atStart : catalogScore(entry, query, words, true);
}

/** Exact label first; a model often capitalizes a source name ("Linear" for "linear"). */
function entriesInGroup(entries: CatalogEntry[], group: string): CatalogEntry[] {
  const exact = entries.filter((entry) => entry.group === group);
  if (exact.length > 0) return exact;
  const lower = group.toLowerCase();
  return entries.filter((entry) => entry.group.toLowerCase() === lower);
}

export function loadCatalogEntry(
  entries: CatalogEntry[],
  args: Record<string, unknown>,
): CatalogEntry {
  const id = String(args.id ?? "");
  const byId = entries.find((candidate) => candidate.id === id);
  if (byId) {
    assertSchemaSize(byId);
    return byId;
  }
  // Models often name a tool by the source label they saw in search ("pc-files:read_file",
  // "pc-files/read_file", "pc-files__read_file") instead of copying the opaque id. Accept a
  // group-qualified name when it identifies exactly one authorized entry.
  const candidates = entries.filter(
    (candidate) =>
      candidate.tool.name === id ||
      catalogShortName(candidate) === id ||
      matchesGroupQualifiedName(candidate, id),
  );
  if (candidates.length === 1) {
    assertSchemaSize(candidates[0]!);
    return candidates[0]!;
  }
  if (candidates.length > 1) {
    throw new Error(
      `Tool name is ambiguous; use one of these ids: ${candidates
        .slice(0, 5)
        .map((candidate) => candidate.id)
        .join(", ")}`,
    );
  }
  throw new UnknownCatalogToolError();
}

/** No catalog entry matches the requested tool. */
export class UnknownCatalogToolError extends Error {
  constructor() {
    super("Tool is unknown or not authorized for this bot. Use the exact id returned by search.");
  }
}

export const GROUP_SEPARATORS = [":", "/", "__", "."];

function matchesGroupQualifiedName(entry: CatalogEntry, id: string): boolean {
  const group = entry.group.toLowerCase();
  const qualifiedName = id.trim();
  const shortName = catalogShortName(entry);
  for (const separator of GROUP_SEPARATORS) {
    let separatorIndex = qualifiedName.indexOf(separator);
    while (separatorIndex !== -1) {
      if (qualifiedName.slice(0, separatorIndex).toLowerCase() === group) {
        const rest = qualifiedName.slice(separatorIndex + separator.length);
        if (rest === shortName || rest === entry.tool.name) return true;
        try {
          if (decodeURIComponent(rest) === shortName) return true;
        } catch {
          // Malformed escape: not a match.
        }
      }
      separatorIndex = qualifiedName.indexOf(separator, separatorIndex + 1);
    }
  }
  return false;
}

function catalogSchemaFits(entry: CatalogEntry): boolean {
  return (
    Buffer.byteLength(JSON.stringify(entry.tool.inputSchema), "utf8") <= SELECTED_SCHEMA_MAX_BYTES
  );
}

function assertSchemaSize(entry: CatalogEntry): void {
  if (!catalogSchemaFits(entry)) throw new Error("Tool schema is too large");
}

export function resolveCatalogCall(
  call: ConnectorCall,
  entries: CatalogEntry[],
): { call: ConnectorCall; tool: ConnectorTool } {
  const entry = loadCatalogEntry(entries, call.args);
  const args = call.args.arguments;
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw new Error("Tool arguments must be an object");
  }
  const schema = entry.tool.inputSchema;
  let parsed: Record<string, unknown>;
  try {
    parsed = parseConnectorToolArgs(schema, args as Record<string, unknown>);
  } catch (error) {
    if (!(error instanceof InvalidToolArgsError)) throw error;
    // Only arguments that fail as sent are coerced, so a valid call is never altered.
    parsed = parseConnectorToolArgs(
      schema,
      coerceToolArgs(schema, args) as Record<string, unknown>,
    );
  }
  return {
    tool: entry.tool,
    call: {
      ...call,
      tool: entry.tool.name,
      args: parsed,
      route: entry.tool.route,
    },
  };
}

type JsonObject = Record<string, unknown>;

function schemaTypes(schema: JsonObject): string[] {
  return [schema.type].flat().filter((type): type is string => typeof type === "string");
}

const PLAIN_INTEGER = /^-?\d+$/;
const PLAIN_NUMBER = /^-?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;

/** A JSON number past these bounds was already rounded or prints in exponent form. */
const printsExactly = (value: number) =>
  Number.isSafeInteger(value) ||
  (Number.isFinite(value) && !Number.isInteger(value) && Math.abs(value) < 1e21);

/** Models often send an id as a number where the schema says string (or `"5"` for an integer).
 * Convert only those unambiguous scalar mismatches, following properties, items, local refs and
 * unions; anything else is left for validation to reject. Applied to model-supplied arguments
 * only: stored arguments stay strictly validated. */
export function coerceToolArgs(
  schema: JsonObject,
  value: unknown,
  root: JsonObject = schema,
  depth = 0,
  // Shared across one pass: self-referencing unions would otherwise branch exponentially.
  budget = { calls: 10_000 },
): unknown {
  if (depth > 32 || --budget.calls < 0) return value;
  if (typeof schema.$ref === "string") {
    const target = localSchemaReference(root, schema.$ref);
    return isRecord(target) ? coerceToolArgs(target, value, root, depth + 1, budget) : value;
  }
  const union = schema.anyOf ?? schema.oneOf;
  if (Array.isArray(union)) {
    const alternatives = union.filter(isRecord);
    const matches = (alt: JsonObject) => {
      const types = schemaTypes(alt);
      return (
        (types.includes("string") && typeof value === "string") ||
        (types.includes("number") && typeof value === "number") ||
        (types.includes("integer") && Number.isInteger(value)) ||
        (types.includes("boolean") && typeof value === "boolean")
      );
    };
    if (alternatives.some(matches)) return value;
    for (const alt of alternatives) {
      const coerced = coerceToolArgs(alt, value, root, depth + 1, budget);
      if (coerced !== value) return coerced;
    }
    return value;
  }
  const types = schemaTypes(schema);
  if (typeof value === "number" || typeof value === "boolean") {
    const exact = typeof value === "boolean" || printsExactly(value);
    return exact && types.includes("string") && !types.includes(typeof value)
      ? String(value)
      : value;
  }
  if (typeof value === "string") {
    if (types.includes("string")) return value;
    const text = value.trim();
    if (types.includes("boolean") && (text === "true" || text === "false")) return text === "true";
    const asNumber = PLAIN_NUMBER.test(text) ? Number(text) : Number.NaN;
    if (types.includes("integer") && PLAIN_INTEGER.test(text) && Number.isSafeInteger(asNumber)) {
      return asNumber;
    }
    if (types.includes("number") && printsExactly(asNumber)) return asNumber;
    return value;
  }
  if (Array.isArray(value) && isRecord(schema.items)) {
    const items = schema.items;
    return value.map((item) => coerceToolArgs(items, item, root, depth + 1, budget));
  }
  if (isRecord(value) && isRecord(schema.properties)) {
    const properties = schema.properties;
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => {
        const property = Object.hasOwn(properties, key) ? properties[key] : undefined;
        return [
          key,
          isRecord(property) ? coerceToolArgs(property, entry, root, depth + 1, budget) : entry,
        ];
      }),
    );
  }
  return value;
}

export function parseConnectorToolArgs(
  inputSchema: Record<string, unknown>,
  args: Record<string, unknown>,
): Record<string, unknown> {
  // Zod's fromJSONSchema currently builds loose records for patternProperties and
  // skips additionalProperties: false, so reject that combination instead of
  // letting non-matching keys reach connector execution.
  if (inputSchema.patternProperties != null && inputSchema.additionalProperties === false) {
    throw new Error(
      "Tool schema is unsupported: patternProperties with additionalProperties false",
    );
  }
  const hoisted = hoistPointerRefs(expandRequiredOnlyUnions(inputSchema));
  const relaxed = relaxForZod(hoisted);
  const parsed = z.fromJSONSchema(stripSchemaDefaults(relaxed ?? hoisted) as never).safeParse(args);
  if (!parsed.success) throw invalidToolArgs(parsed.error);
  if (relaxed && !Check(inputSchema, parsed.data)) {
    const [, errors] = Errors(inputSchema, parsed.data);
    throw invalidToolArgs({
      issues: errors.map(({ instancePath, keyword, message, schemaPath }) => ({
        message: `${message} (${schemaPath}/${keyword})`,
        path: instancePath.split("/").slice(1),
      })),
    });
  }
  return parsed.data as Record<string, unknown>;
}

class InvalidToolArgsError extends Error {}

function invalidToolArgs(error: Parameters<typeof z.prettifyError>[0]): Error {
  return new InvalidToolArgsError(`Tool arguments are invalid: ${z.prettifyError(error)}`);
}

// Values under these keywords are data, so a `$ref` key inside them is not a reference.
const LITERAL_KEYWORDS = new Set(["const", "enum", "default", "examples"]);
// Keys of these maps are names, so a property called `default` is still a schema.
const SCHEMA_MAP_KEYWORDS = new Set([
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
  "dependentSchemas",
  "dependencies",
]);

const mapEntries = (node: object, map: (key: string, value: unknown) => unknown) =>
  Object.fromEntries(Object.entries(node).map(([key, value]) => [key, map(key, value)]));

/** Apply `walk` to the values of a schema's keywords, leaving literal data untouched. */
const mapSubschemas = (node: object, walk: (schema: unknown) => unknown): JsonObject =>
  mapEntries(node, (key, value) =>
    LITERAL_KEYWORDS.has(key)
      ? value
      : SCHEMA_MAP_KEYWORDS.has(key) && value != null && typeof value === "object"
        ? mapEntries(value, (_name, schema) => walk(schema))
        : walk(value),
  );

/**
 * JSON Schema `default` is an annotation, not a transform. Zod turns it into `.default(...)`,
 * which injects omitted optional fields and breaks servers that reject action-irrelevant args.
 * Strip schema-level `default` keywords while keeping properties named `"default"` and literal data.
 */
function stripSchemaDefaults(root: JsonObject): JsonObject {
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (!isRecord(node)) return node;
    const { default: _omitted, ...rest } = node;
    return mapSubschemas(rest, walk);
  };
  return walk(root) as JsonObject;
}

/** Zod rejects `not` (except `{}`), `if`/`then`/`else`, `dependentSchemas`/`dependentRequired`,
 * and `unevaluatedProperties`/`unevaluatedItems`. When a schema uses any of them, return a looser
 * copy Zod can parse, or undefined when there is nothing to relax. Branches told apart only by
 * relaxed keywords overlap without them, so `oneOf` becomes `anyOf`. The caller must check the
 * original schema too. */
function relaxForZod(root: JsonObject): JsonObject | undefined {
  let found = false;
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (!isRecord(node)) return node;
    const {
      not,
      if: ifSchema,
      then: thenSchema,
      else: elseSchema,
      dependentSchemas,
      dependentRequired,
      unevaluatedProperties,
      unevaluatedItems,
      ...kept
    } = node;
    if (
      (not !== undefined && !(isRecord(not) && Object.keys(not).length === 0)) ||
      ifSchema !== undefined ||
      thenSchema !== undefined ||
      elseSchema !== undefined ||
      dependentSchemas !== undefined ||
      dependentRequired !== undefined ||
      unevaluatedProperties !== undefined ||
      unevaluatedItems !== undefined
    ) {
      found = true;
    }
    const { oneOf, ...rest } = mapSubschemas(kept, walk);
    if (oneOf === undefined) return rest;
    if (rest.anyOf === undefined) return { ...rest, anyOf: oneOf };
    const allOf = Array.isArray(rest.allOf) ? rest.allOf : [];
    return { ...rest, allOf: [...allOf, { anyOf: oneOf }] };
  };
  const relaxed = walk(root) as JsonObject;
  return found ? relaxed : undefined;
}

const REQUIRED_ONLY_BRANCH_KEYWORDS = new Set(["required", "title", "description", "$comment"]);
// Expanded union branches share subtrees, but downstream schema walks and Zod's
// fromJSONSchema visit every occurrence. Cap the walk so repeated nested unions
// cannot explode exponentially.
const MAX_SCHEMA_WALK_NODES = 50_000;

/** Zod's fromJSONSchema drops the object type from a oneOf/anyOf branch that only lists
 * required keys, so every branch becomes an empty object and an exclusive union rejects any
 * argument. Expand those branches to full object variants of their parent schema. */
function expandRequiredOnlyUnions(root: JsonObject): JsonObject {
  let expandedEntries = 0;
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (!isRecord(node)) return node;
    const result = mapSubschemas(node, walk);
    if (result.type !== "object" || !isRecord(result.properties)) return result;
    for (const keyword of ["oneOf", "anyOf"] as const) {
      const branches = result[keyword];
      if (
        !Array.isArray(branches) ||
        branches.length === 0 ||
        !branches.every(
          (branch) =>
            isRecord(branch) &&
            Array.isArray(branch.required) &&
            branch.required.length > 0 &&
            branch.required.every((name) => typeof name === "string") &&
            Object.keys(branch).every((key) => REQUIRED_ONLY_BRANCH_KEYWORDS.has(key)),
        )
      ) {
        continue;
      }
      const base: JsonObject = { ...result };
      delete base.oneOf;
      delete base.anyOf;
      delete base.required;
      // Bound copied properties before building branches so a wide parent schema with many
      // branches cannot allocate millions of entries before hoistPointerRefs caps the walk.
      expandedEntries += branches.length * (Object.keys(base).length + 1);
      if (expandedEntries > MAX_SCHEMA_WALK_NODES) {
        throw new Error("Tool schema is too complex to validate");
      }
      // Keep the parent's required list in place instead of copying it into every branch:
      // it still applies to the parent object, and duplicating a large list per branch can
      // amplify memory use before hoistPointerRefs bounds the walk.
      result[keyword] = branches.map((branch) => ({
        ...base,
        ...(branch as JsonObject),
      }));
    }
    return result;
  };
  return walk(root) as JsonObject;
}

/** Zod resolves only `#` and `#/$defs/<name>` refs, but a valid schema may point anywhere in
 * itself (`#/properties/values/anyOf/0`). Copy each such target into the definitions map and
 * point the ref there; targets are registered before they are walked so cycles stay refs. */
function hoistPointerRefs(root: Record<string, unknown>): Record<string, unknown> {
  // Mirrors Zod's draft detection, which decides the prefix its resolver accepts.
  const legacyDraft =
    root.$schema === "http://json-schema.org/draft-07/schema#" ||
    root.$schema === "http://json-schema.org/draft-04/schema#";
  const defsKey = legacyDraft ? "definitions" : "$defs";
  // Zod looks every name up in `$defs ?? definitions`, whichever prefix the ref used.
  const container =
    root.$defs != null ? "$defs" : root.definitions != null ? "definitions" : defsKey;
  const existing = (root[container] ?? {}) as Record<string, unknown>;
  const hoistedNames = new Map<unknown, string>();
  const hoisted: Record<string, unknown> = {};

  let visited = 0;
  const walk = (node: unknown): unknown => {
    if (visited++ >= MAX_SCHEMA_WALK_NODES) {
      throw new Error("Tool schema is too complex to validate");
    }
    if (Array.isArray(node)) return node.map(walk);
    if (node == null || typeof node !== "object") return node;
    const result = mapSubschemas(node, walk);
    const ref = result.$ref;
    if (typeof ref !== "string" || !ref.startsWith("#/")) return result;
    const segments = ref.slice(2).split("/");
    if (segments.length === 2 && segments[0] === defsKey) return result;
    const target = localSchemaReference(root, ref);
    if (target === undefined) return result;
    let name = hoistedNames.get(target);
    if (!name) {
      name = `ref${hoistedNames.size}`;
      while (Object.hasOwn(existing, name)) name = `_${name}`;
      hoistedNames.set(target, name);
      hoisted[name] = walk(target);
    }
    return { ...result, $ref: `#/${defsKey}/${name}` };
  };

  const walked = walk(root) as Record<string, unknown>;
  if (hoistedNames.size === 0) return root;
  return { ...walked, [container]: { ...(walked[container] as object), ...hoisted } };
}

export function assertConnectorToolArgs(
  inputSchema: Record<string, unknown>,
  args: Record<string, unknown>,
): void {
  parseConnectorToolArgs(inputSchema, args);
}

export async function* executeLazyCatalogControl(
  call: ConnectorCall,
  entries: CatalogEntry[],
  executeResolved: (resolved: ConnectorCall) => AsyncIterable<ConnectorEvent>,
): AsyncIterable<ConnectorEvent> {
  if (call.route?.toolName === CATALOG_SEARCH) {
    yield {
      type: "result",
      data: searchCatalog(
        entries,
        call.args,
        call.withCatalogSchemas || (call.route.inlineCatalogSchemas ? "compact" : false),
      ),
    };
    return;
  }
  if (call.route?.toolName === CATALOG_LOAD) {
    const entry = loadCatalogEntry(entries, call.args);
    yield {
      type: "result",
      data: {
        id: call.withCatalogSchemas ? entry.id : call.args.id,
        name: entry.tool.name,
        description: entry.tool.description.slice(0, MAX_LOADED_DESCRIPTION_LENGTH),
        inputSchema: entry.tool.inputSchema,
        readOnly: entry.tool.readOnly === true,
      },
    };
    return;
  }
  const resolved = resolveCatalogCall(call, entries);
  yield* executeResolved(resolved.call);
}

export function uniquifyInstalledToolName(installId: string, toolName: string): string {
  return `installed__${installId}__${toolName}`;
}

/** A saved qualified name still designates its own install when a collision disappears. */
export function resolveInstalledAlias(call: ConnectorCall, entries: CatalogEntry[]) {
  const entry = entries.find(({ tool }) => {
    if (tool.name === call.tool) return true;
    const id = tool.route?.resourceId;
    return (
      id &&
      !tool.name.startsWith("installed__") &&
      uniquifyInstalledToolName(id, tool.name) === call.tool
    );
  });
  if (!entry) return undefined;
  const resolved = resolveCatalogCall(
    { ...call, args: { id: entry.id, arguments: call.args } },
    entries,
  );
  // Check approval rules under both the current name and the one the watch saved.
  if (resolved.tool.name !== call.tool)
    resolved.tool = { ...resolved.tool, previousName: call.tool };
  return resolved;
}

/**
 * Prefix a name that appears on more than one install, shares a built-in's name, or already
 * looks prefixed, so every surface uses the same name and no server can imitate a built-in or
 * another install's alias to share its approval rules.
 */
export function disambiguateInstalledToolNames(
  tools: ConnectorTool[],
  reservedNames?: ReadonlySet<string>,
): ConnectorTool[] {
  const counts = new Map<string, number>();
  for (const tool of tools) {
    const key = tool.name.toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const reservedLower = reservedNames
    ? new Set([...reservedNames].map((name) => name.toLowerCase()))
    : undefined;
  return tools.map((tool) => {
    const resourceId = tool.route?.resourceId;
    const lower = tool.name.toLowerCase();
    const needsPrefix =
      (counts.get(lower) ?? 0) > 1 ||
      Boolean(reservedLower?.has(lower)) ||
      lower.startsWith("installed__");
    if (!resourceId || !needsPrefix) return tool;
    return { ...tool, name: uniquifyInstalledToolName(resourceId, tool.name) };
  });
}

function catalogEntryId(tool: ConnectorTool): string {
  const route = tool.route;
  if (!route?.resourceId) return tool.name;
  return catalogIdForRoute({ ...route, resourceId: route.resourceId });
}

function catalogGroupOf(tool: ConnectorTool): string {
  const labeled = tool.route?.catalogGroup?.trim();
  if (labeled) return labeled.slice(0, MAX_GROUP_LENGTH);
  return "other";
}

function catalogShortName(entry: CatalogEntry): string {
  const routeName = entry.tool.route?.toolName?.trim();
  if (routeName) return routeName;
  return entry.tool.name;
}

export function groupedNames(entries: CatalogEntry[]): CatalogNameGroup[] {
  const byGroup = new Map<string, string[]>();
  for (const entry of entries) {
    const names = byGroup.get(entry.group) ?? [];
    names.push(catalogShortName(entry));
    byGroup.set(entry.group, names);
  }
  return [...byGroup.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([group, names]) => ({
      group,
      names: [...new Set(names)].sort((left, right) => left.localeCompare(right)),
    }));
}

function listNames(entries: CatalogEntry[]): string[] {
  return [...new Set(entries.map(catalogShortName))].sort((left, right) =>
    left.localeCompare(right),
  );
}

function searchWords(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

function isExactName(entry: CatalogEntry, query: string): boolean {
  return entry.tool.name.toLowerCase() === query || catalogShortName(entry).toLowerCase() === query;
}

/**
 * Score each query word on its best field: a name word outranks the source, which outranks
 * the description. A word matches the start of a word in that field, so "project" finds
 * list_projects, or with inside set anywhere in one. An exact tool name ranks above everything.
 */
function catalogScore(
  entry: CatalogEntry,
  query: string,
  words: string[],
  inside: boolean,
): { matched: number; score: number } {
  if (isExactName(entry, query)) return { matched: words.length, score: Number.MAX_SAFE_INTEGER };
  const fields = [
    { words: searchWords(`${entry.tool.name} ${catalogShortName(entry)}`), weight: 3 },
    { words: searchWords(entry.group), weight: 2 },
    { words: searchWords(entry.tool.description), weight: 1 },
  ];
  let matched = 0;
  let score = 0;
  for (const word of words) {
    const weight = Math.max(
      0,
      ...fields
        .filter((field) =>
          field.words.some((candidate) =>
            inside ? candidate.includes(word) : candidate.startsWith(word),
          ),
        )
        .map((field) => field.weight),
    );
    if (weight > 0) {
      matched += 1;
      score += weight;
    }
  }
  return { matched, score };
}
