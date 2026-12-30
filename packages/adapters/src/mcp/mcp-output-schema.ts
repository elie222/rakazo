import { AsyncLocalStorage } from "node:async_hooks";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { AnySchema, SchemaOutput } from "@modelcontextprotocol/sdk/server/zod-compat.js";
import type { RequestOptions } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { ClientRequest } from "@modelcontextprotocol/sdk/types.js";
import { CallToolResultSchema, ListToolsResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import type {
  JsonSchemaType,
  JsonSchemaValidator,
  JsonSchemaValidatorResult,
  jsonSchemaValidator,
} from "@modelcontextprotocol/sdk/validation/types.js";
import { isRecord, redactSecrets } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import { z } from "zod";
import { redactConnectorPayload } from "../integrations/connector-safety.js";

const PATTERN_PREVIEW_CHARS = 160;
const REASON_PREVIEW_CHARS = 300;
const MAX_LOGGED_PATTERNS = 8;
const LITERAL_KEYWORDS = new Set(["const", "enum", "default", "examples", "example"]);
// Keys of these maps are names, so an entry called `const` is still a schema.
const SCHEMA_MAP_KEYWORDS = new Set([
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
  "dependentSchemas",
  "dependencies",
]);
// A backslash before one of these is significant in a unicode regular expression.
const REGEX_SYNTAX = new Set("\\^$.*+?()[]{}|".split(""));

// Ajv retains every schema it compiles. Share compilers across pages of one
// listing for $refs, but not across refreshes (which can even redefine the same
// $id). Alias-expanded schemas keep the same $id, so they need their own set.
type ListingCompilers = {
  strict: AjvJsonSchemaValidator;
  aliases: AjvJsonSchemaValidator;
};
const listingCompiler = new AsyncLocalStorage<ListingCompilers>();

export function withMcpOutputSchemas<T>(list: () => Promise<T>): Promise<T> {
  return listingCompiler.run(
    { strict: new AjvJsonSchemaValidator(), aliases: new AjvJsonSchemaValidator() },
    list,
  );
}

/**
 * Compiler for MCP tool output schemas.
 *
 * Listing tools compiles every output schema before the list is returned, so one
 * `pattern` Ajv rejects under its unicode flag (for example `\:`) hides every
 * tool on that server. Valid schemas keep Ajv's default unicode regular
 * expressions. A schema that cannot be compiled is checked without the patterns
 * that failed, and if it still cannot be compiled that tool's output is accepted
 * and the failure is logged.
 *
 * Some servers declare protobuf enum names (`SITE_OWNER`, `BY_PROPERTY`) and
 * then return the JSON encoding of those names (`siteOwner`, `byProperty`).
 * Results that already match the declared schema stay on the strict check.
 * A failed check is retried with those JSON aliases added; any other mismatch
 * still fails. The retry uses the same repaired schema as the first check, and
 * during listing it shares alias-expanded copies so `$ref` can reach them.
 */
export function createMcpJsonSchemaValidator(): jsonSchemaValidator {
  return {
    getValidator<T>(schema: JsonSchemaType): JsonSchemaValidator<T> {
      const listing = listingCompiler.getStore();
      try {
        const strict = listing?.strict ?? new AjvJsonSchemaValidator();
        return withJsonEnumAliases(schema, strict.getValidator(schema), listing?.aliases);
      } catch (error) {
        const repaired = compileWithoutInvalidPatterns<T>(schema, error);
        return withJsonEnumAliases(repaired.schema, repaired.validator, listing?.aliases);
      }
    },
  };
}

/** An MCP client that tolerates uncompilable or non-object output schemas and non-object results. */
export function createMcpClient(
  info: { name: string; version: string },
  options?: NonNullable<ConstructorParameters<typeof Client>[1]>,
): ToleratingMcpClient {
  return new ToleratingMcpClient(info, {
    ...options,
    jsonSchemaValidator: createMcpJsonSchemaValidator(),
  });
}

const MAX_LOGGED_TOOLS = 8;
const TOOL_NAME_PREVIEW_CHARS = 120;
const OutputSchemaShape = ListToolsResultSchema.shape.tools.element.shape.outputSchema;

/**
 * The SDK's `tools/list` result requires every `outputSchema` to have root
 * `type: "object"`, so one tool declaring an array, string or untyped output
 * rejects the whole list. Such a schema is removed before the result is
 * checked: the tool is still listed, its output is not validated, and the
 * removal is logged.
 */
const ToleratedListToolsResultSchema = z.preprocess(
  withoutNonObjectOutputSchemas,
  ListToolsResultSchema,
);

/**
 * The SDK requires `structuredContent` to be an object, but some servers (GitHub's, for
 * example) return an array from list tools, which would reject the whole result.
 */
export const ToleratedCallToolResultSchema = CallToolResultSchema.extend({
  structuredContent: z.unknown().optional(),
});

class ToleratingMcpClient extends Client {
  private listingSchema: AnySchema = ToleratedListToolsResultSchema;

  /** A gateway can echo its URL even in a successful listing. Sanitize before the SDK
   * compiles and logs schema diagnostics. Never rename a tool into another approval target. */
  protectListing(secrets: string[]) {
    this.listingSchema =
      secrets.length === 0
        ? ToleratedListToolsResultSchema
        : z.preprocess((result) => {
            if (!isRecord(result) || !Array.isArray(result.tools)) return result;
            const tools = result.tools.filter(
              (tool) =>
                !isRecord(tool) ||
                typeof tool.name !== "string" ||
                redactSecrets(tool.name, secrets) === tool.name,
            );
            return { ...result, tools: redactConnectorPayload(tools, secrets) };
          }, ToleratedListToolsResultSchema);
  }

  override request<T extends AnySchema>(
    request: ClientRequest,
    resultSchema: T,
    options?: RequestOptions,
  ): Promise<SchemaOutput<T>> {
    if (request.method === "tools/list" && (resultSchema as AnySchema) === ListToolsResultSchema) {
      return super.request(request, this.listingSchema, options) as Promise<SchemaOutput<T>>;
    }
    if (request.method === "tools/call" && (resultSchema as AnySchema) === CallToolResultSchema) {
      return super.request(request, ToleratedCallToolResultSchema, options) as Promise<
        SchemaOutput<T>
      >;
    }
    return super.request(request, resultSchema, options);
  }
}

function withoutNonObjectOutputSchemas(result: unknown): unknown {
  if (!isRecord(result) || !Array.isArray(result.tools)) return result;
  const dropped: string[] = [];
  const tools = result.tools.map((tool: unknown) => {
    if (!isRecord(tool) || tool.outputSchema === undefined) return tool;
    if (OutputSchemaShape.safeParse(tool.outputSchema).success) return tool;
    dropped.push(typeof tool.name === "string" ? tool.name : "");
    const { outputSchema: _dropped, ...rest } = tool;
    return rest;
  });
  if (dropped.length === 0) return result;
  getLogger().warn("mcp tool output schema is not an object schema; listing the tool without it", {
    tools: dropped.slice(0, MAX_LOGGED_TOOLS).map((name) => preview(name, TOOL_NAME_PREVIEW_CHARS)),
    toolCount: dropped.length,
  });
  return { ...result, tools };
}

const PROTO_ENUM_NAME = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/;

/**
 * Keep the declared output check, and if it fails accept protobuf enum names
 * written in JSON form. The original result is returned unchanged.
 */
function withJsonEnumAliases<T>(
  schema: JsonSchemaType,
  validate: JsonSchemaValidator<T>,
  aliasCompiler?: AjvJsonSchemaValidator,
): JsonSchemaValidator<T> {
  // Listing compiles every schema up front so a later `$ref` can resolve to the
  // alias-expanded copy, including schemas that added no aliases of their own.
  let relaxed: JsonSchemaValidator<T> | null | undefined =
    aliasCompiler == null ? undefined : compileJsonEnumAliasValidator<T>(schema, aliasCompiler);
  return (input: unknown): JsonSchemaValidatorResult<T> => {
    const result = validate(input);
    if (result.valid) return result;
    if (relaxed === undefined) relaxed = compileJsonEnumAliasValidator<T>(schema);
    if (relaxed == null) return result;
    const aliased = relaxed(input);
    if (!aliased.valid) return result;
    return { valid: true, data: input as T, errorMessage: undefined };
  };
}

function compileJsonEnumAliasValidator<T>(
  schema: JsonSchemaType,
  compiler?: AjvJsonSchemaValidator,
): JsonSchemaValidator<T> | null {
  const expanded: string[] = [];
  let aliased: JsonSchemaType;
  try {
    aliased = withJsonEnumAliasValues(schema, expanded);
  } catch {
    return null;
  }
  if (compiler == null && expanded.length === 0) return null;
  try {
    // A separate compiler keeps this schema's $id from resolving to the strict copy.
    return (compiler ?? new AjvJsonSchemaValidator()).getValidator<T>(aliased);
  } catch {
    return null;
  }
}

/** A copy of `schema` whose protobuf-style string enums also allow the JSON alias. */
function withJsonEnumAliasValues(schema: JsonSchemaType, expanded: string[]): JsonSchemaType {
  const copy = structuredClone(schema);
  addJsonEnumAliasValues(copy, expanded);
  return copy;
}

function addJsonEnumAliasValues(value: unknown, expanded: string[]): void {
  if (Array.isArray(value)) {
    for (const item of value) addJsonEnumAliasValues(item, expanded);
    return;
  }
  if (!isRecord(value)) return;
  if (Array.isArray(value.enum)) {
    const aliases: string[] = [];
    for (const entry of value.enum) {
      if (typeof entry !== "string") continue;
      const alias = jsonEnumAlias(entry);
      if (alias == null || value.enum.includes(alias) || aliases.includes(alias)) continue;
      aliases.push(alias);
      expanded.push(entry);
    }
    if (aliases.length > 0) value.enum = [...value.enum, ...aliases];
  }
  for (const [key, child] of Object.entries(value)) {
    if (LITERAL_KEYWORDS.has(key)) continue;
    if (SCHEMA_MAP_KEYWORDS.has(key) && isRecord(child)) {
      for (const schema of Object.values(child)) addJsonEnumAliasValues(schema, expanded);
    } else {
      addJsonEnumAliasValues(child, expanded);
    }
  }
}

/** `SITE_OWNER` → `siteOwner`, `BY_PROPERTY` → `byProperty`, `AUTO` → `auto`. */
function jsonEnumAlias(value: string): string | undefined {
  if (!PROTO_ENUM_NAME.test(value)) return undefined;
  const alias = value
    .toLowerCase()
    .replace(/_([a-z0-9])/g, (_match, char: string) => char.toUpperCase());
  return alias === value ? undefined : alias;
}

function compileWithoutInvalidPatterns<T>(
  schema: JsonSchemaType,
  error: unknown,
): { schema: JsonSchemaType; validator: JsonSchemaValidator<T> } {
  const dropped: string[] = [];
  let degraded: JsonSchemaType;
  try {
    degraded = withoutInvalidUnicodePatterns(schema, dropped);
  } catch (cloneError) {
    return { schema, validator: skipOutputValidation(cloneError) };
  }
  try {
    // A failed compile stays cached under the schema's $id, so the repaired
    // schema has to be compiled by a new instance.
    const validator = new AjvJsonSchemaValidator().getValidator<T>(degraded);
    if (dropped.length > 0) {
      getLogger().warn(
        "mcp output schema pattern is invalid under unicode regular expressions; validating without it",
        {
          patterns: dropped
            .slice(0, MAX_LOGGED_PATTERNS)
            .map((pattern) => preview(pattern, PATTERN_PREVIEW_CHARS)),
          patternCount: dropped.length,
          reason: preview(errorText(error), REASON_PREVIEW_CHARS),
        },
      );
    }
    return { schema: degraded, validator };
  } catch (retryError) {
    return { schema: degraded, validator: skipOutputValidation(retryError) };
  }
}

function skipOutputValidation<T>(error: unknown): JsonSchemaValidator<T> {
  getLogger().warn(
    "mcp output schema could not be compiled; skipping output validation for that tool",
    {
      reason: preview(errorText(error), REASON_PREVIEW_CHARS),
    },
  );
  return (input: unknown): JsonSchemaValidatorResult<T> => ({
    valid: true,
    data: input as T,
    errorMessage: undefined,
  });
}

/** A copy of `schema` with `pattern` values that `new RegExp(pattern, "u")` rejects
 * removed. A `patternProperties` key is rewritten when dropping unnecessary identity
 * escapes leaves an equivalent unicode pattern; a key that cannot be kept is removed
 * and `additionalProperties` is removed with it so those names are not rejected.
 * The original is left unchanged. */
function withoutInvalidUnicodePatterns(schema: JsonSchemaType, dropped: string[]): JsonSchemaType {
  const copy = structuredClone(schema);
  stripInvalidUnicodePatterns(copy, dropped);
  return copy;
}

function stripInvalidUnicodePatterns(value: unknown, dropped: string[]): void {
  if (Array.isArray(value)) {
    for (const item of value) stripInvalidUnicodePatterns(item, dropped);
    return;
  }
  if (value === null || typeof value !== "object") return;
  const record = value as Record<string, unknown>;
  if (typeof record.pattern === "string" && !compilesWithUnicodeFlag(record.pattern)) {
    dropped.push(record.pattern);
    delete record.pattern;
  }
  repairPatternProperties(record, dropped);
  for (const [key, child] of Object.entries(record)) {
    if (LITERAL_KEYWORDS.has(key)) continue;
    if (SCHEMA_MAP_KEYWORDS.has(key) && isRecord(child)) {
      for (const schema of Object.values(child)) stripInvalidUnicodePatterns(schema, dropped);
    } else {
      stripInvalidUnicodePatterns(child, dropped);
    }
  }
}

/** Keeps a `patternProperties` entry when its key can be an equivalent unicode pattern. */
function repairPatternProperties(record: Record<string, unknown>, dropped: string[]): void {
  const properties = record.patternProperties;
  if (!isRecord(properties)) return;
  let droppedKey = false;
  for (const key of Object.keys(properties)) {
    const normalized = unicodeCompatiblePattern(key);
    if (normalized == null) {
      dropped.push(key);
      delete properties[key];
      droppedKey = true;
      continue;
    }
    // Ajv ignores a pattern key named `__proto__`. A group matches the same text.
    const keyToStore = normalized === "__proto__" ? "(?:__proto__)" : normalized;
    if (keyToStore === key) continue;
    const schema = properties[key];
    delete properties[key];
    if (Object.hasOwn(properties, keyToStore)) {
      const existing = Object.getOwnPropertyDescriptor(properties, keyToStore)?.value;
      setOwn(properties, keyToStore, { allOf: [existing, schema] });
      continue;
    }
    setOwn(properties, keyToStore, schema);
  }
  if (Object.keys(properties).length === 0) delete record.patternProperties;
  if (droppedKey) delete record.additionalProperties;
}

/** `pattern` when it compiles with the unicode flag, or with identity escapes removed. */
function unicodeCompatiblePattern(pattern: string): string | undefined {
  if (compilesWithUnicodeFlag(pattern)) return pattern;
  const normalized = withoutUnnecessaryIdentityEscapes(pattern);
  if (normalized != null && normalized !== pattern && compilesWithUnicodeFlag(normalized)) {
    return normalized;
  }
  return undefined;
}

/** Drops backslashes that only quote a non-syntax character (`\:`, `\/`, `\-` outside a class). */
function withoutUnnecessaryIdentityEscapes(pattern: string): string | undefined {
  let normalized = "";
  let inClass = false;
  // `^` right after `[` negates. `]` ends the class, including an empty `[^]`.
  let atClassStart = false;
  for (let index = 0; index < pattern.length; index++) {
    const char = pattern.charAt(index);
    if (char === "\\") {
      if (index + 1 >= pattern.length) return undefined;
      const escaped = pattern.charAt(index + 1);
      normalized += identityEscape(escaped, inClass) ? escaped : `\\${escaped}`;
      index += 1;
      atClassStart = false;
      continue;
    }
    if (char === "[" && !inClass) {
      normalized += char;
      inClass = true;
      atClassStart = true;
      continue;
    }
    if (inClass && char === "]") {
      normalized += char;
      inClass = false;
      atClassStart = false;
      continue;
    }
    if (inClass && atClassStart) {
      const negation = char === "^" && normalized.endsWith("[");
      normalized += char;
      atClassStart = negation;
      continue;
    }
    normalized += char;
  }
  return normalized;
}

function setOwn(record: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(record, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function identityEscape(char: string, inClass: boolean): boolean {
  if (REGEX_SYNTAX.has(char) || (inClass && char === "-")) return false;
  return !/^[0-9A-Za-z]$/.test(char);
}

function compilesWithUnicodeFlag(pattern: string): boolean {
  try {
    new RegExp(pattern, "u");
    return true;
  } catch {
    return false;
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function preview(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}...` : value;
}
