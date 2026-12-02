import type { AdapterContext } from "@rakazo/adapter-kit";
import { bestEffort } from "@rakazo/logging";
import { computerFileInputSchema } from "../../../integrations/computer-file-input.tool-definition.js";
import { COMPOSIO_MULTI_EXECUTE_TOOL } from "./composio-batch.js";

type Schema = Record<string, unknown>;

/** The SDK surface that turns a file on the bot's computer into a tool's file input. */
export type ComposioFileClient = {
  tools?: {
    getRawComposioToolBySlug(
      slug: string,
      options?: undefined,
      requestOptions?: { signal?: AbortSignal },
    ): Promise<{ toolkit?: { slug: string }; inputParameters?: unknown }>;
  };
  files?: {
    upload(params: {
      file: File;
      toolSlug: string;
      toolkitSlug: string;
    }): Promise<{ name: string; mimetype: string; s3key: string }>;
  };
};

const FILE_INPUT = "file_uploadable";
const SCHEMA_RESULT_TOOLS = new Set(["COMPOSIO_SEARCH_TOOLS", "COMPOSIO_GET_TOOL_SCHEMAS"]);
const SCHEMA_VARIANTS = ["anyOf", "oneOf", "allOf"] as const;
const SCHEMA_CACHE_LIMIT = 500;

function isObject(value: unknown): value is Schema {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hasFileInput(schema: unknown): boolean {
  if (Array.isArray(schema)) return schema.some(hasFileInput);
  if (!isObject(schema)) return false;
  if (schema[FILE_INPUT] === true) return true;
  return Object.values(schema).some(hasFileInput);
}

/** The session's own tools, which search for and run app tools, have no file inputs. */
export function isComposioSessionTool(tool: string): boolean {
  return tool.startsWith("COMPOSIO_");
}

/** Session tools whose results carry app tool schemas for the model to read. */
export function returnsToolSchemas(tool: string): boolean {
  return SCHEMA_RESULT_TOOLS.has(tool);
}

function isTextSchema(schema: unknown): boolean {
  return isObject(schema) && schema.type === "string" && !hasFileInput(schema);
}

/** Shows each file input in a tool schema as a path on the bot's computer. */
export function withComputerFileInputs(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withComputerFileInputs);
  if (!isObject(value)) return value;
  if (value[FILE_INPUT] === true) return computerFileInputSchema(value.description);
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, withComputerFileInputs(item)]),
  );
}

async function withUploadedFiles(
  schema: unknown,
  value: unknown,
  upload: (path: string) => Promise<unknown>,
): Promise<unknown> {
  if (!isObject(schema)) return value;
  if (schema[FILE_INPUT] === true) return typeof value === "string" ? upload(value) : value;
  let next = value;
  for (const key of SCHEMA_VARIANTS) {
    const variants = schema[key];
    if (!Array.isArray(variants)) continue;
    // A string a plain text alternative also accepts stays text.
    if (key !== "allOf" && typeof next === "string" && variants.some(isTextSchema)) continue;
    for (const variant of variants) {
      if (hasFileInput(variant)) next = await withUploadedFiles(variant, next, upload);
    }
  }
  if (Array.isArray(next)) {
    const items = [];
    for (const item of next) items.push(await withUploadedFiles(schema.items, item, upload));
    return items;
  }
  if (isObject(next) && isObject(schema.properties)) {
    const properties = schema.properties;
    const fields: Schema = {};
    for (const [key, item] of Object.entries(next)) {
      fields[key] = await withUploadedFiles(properties[key], item, upload);
    }
    return fields;
  }
  return next;
}

/**
 * A tool's file input takes a key in the provider's own file storage. The bot passes the path of
 * a file on its computer instead, and this uploads that file and passes the key it gets back.
 */
export function composioFileInputs(sdk: () => Promise<ComposioFileClient>) {
  const tools = new Map<string, { toolkit: string; inputParameters: Schema } | null>();

  async function fileInputTool(slug: string, signal: AbortSignal) {
    if (tools.has(slug)) return tools.get(slug);
    const tool = await bestEffort(
      "read connector tool file inputs",
      sdk().then((client) => client.tools?.getRawComposioToolBySlug(slug, undefined, { signal })),
    );
    if (!tool) return undefined;
    const found =
      tool.toolkit?.slug && isObject(tool.inputParameters) && hasFileInput(tool.inputParameters)
        ? { toolkit: tool.toolkit.slug, inputParameters: tool.inputParameters }
        : null;
    if (tools.size >= SCHEMA_CACHE_LIMIT) tools.delete(tools.keys().next().value as string);
    tools.set(slug, found);
    return found;
  }

  async function prepareTool(slug: string, args: Schema, context: AdapterContext) {
    const read = context.readComputerFile;
    if (!read || isComposioSessionTool(slug)) return args;
    const tool = await fileInputTool(slug, context.signal);
    if (!tool) return args;
    const { files } = await sdk();
    if (!files) return args;
    const prepared = await withUploadedFiles(tool.inputParameters, args, async (path) => {
      const file = await read(path);
      return files.upload({
        file: new File([new Uint8Array(file.content)], file.name, { type: file.mimeType }),
        toolSlug: slug,
        toolkitSlug: tool.toolkit,
      });
    });
    return isObject(prepared) ? prepared : args;
  }

  return async function prepare(
    tool: string,
    args: Schema,
    context: AdapterContext,
  ): Promise<Schema> {
    if (tool !== COMPOSIO_MULTI_EXECUTE_TOOL || !Array.isArray(args.tools)) {
      return prepareTool(tool, args, context);
    }
    const items = [];
    for (const item of args.tools) {
      items.push(
        isObject(item) && typeof item.tool_slug === "string" && isObject(item.arguments)
          ? { ...item, arguments: await prepareTool(item.tool_slug, item.arguments, context) }
          : item,
      );
    }
    return { ...args, tools: items };
  };
}
