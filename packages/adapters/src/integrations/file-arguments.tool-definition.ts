import { isRecord } from "@rakazo/core";

type ObjectSchema = { type: "object"; properties?: Record<string, object>; [key: string]: unknown };

/** Argument through which the model marks text arguments that hold a file from its computer. */
export const FILE_ARGUMENTS = "rakazo_file_arguments";

/** Keywords that limit a string, so a path set in its place could fail them. */
const STRING_LIMITS = [
  "pattern",
  "format",
  "minLength",
  "maxLength",
  "contentEncoding",
  "contentMediaType",
];

/** Whether an argument, or one of its alternatives, takes text that is not one of fixed values. */
function takesText(schema: unknown, limited: boolean): boolean {
  if (!isRecord(schema) || "enum" in schema || "const" in schema) return false;
  const alternatives = schema.anyOf ?? schema.oneOf;
  if (Array.isArray(alternatives)) return alternatives.some((item) => takesText(item, limited));
  return (
    [schema.type].flat().includes("string") &&
    (limited || !STRING_LIMITS.some((keyword) => keyword in schema))
  );
}

/** The arguments a file can be attached to, unless the tool has an argument of the list's name. */
export function fileArgumentNames(schema: ObjectSchema): string[] | undefined {
  const { properties } = schema;
  if (!properties || FILE_ARGUMENTS in properties) return undefined;
  const names = Object.keys(properties).filter((name) => takesText(properties[name], true));
  return names.length > 0 ? names : undefined;
}

/**
 * Offers file attachment on a tool's text arguments: the model sets one to a file's path. An
 * argument whose own pattern, format or length would reject a path also accepts a plain string;
 * the server still checks the value it gets.
 */
export function withFileArguments(schema: ObjectSchema): ObjectSchema {
  const names = fileArgumentNames(schema);
  if (!names) return schema;
  const properties: Record<string, object> = { ...schema.properties };
  for (const name of names) {
    const property = properties[name]!;
    if (takesText(property, false)) continue;
    properties[name] = {
      anyOf: [
        property,
        {
          type: "string",
          description: `The path of a file on your computer, listed in ${FILE_ARGUMENTS}.`,
        },
      ],
    };
  }
  return {
    ...schema,
    properties: {
      ...properties,
      [FILE_ARGUMENTS]: {
        type: "array",
        description:
          "Optional. Names the string arguments you set to the path of a file on your computer. Each file's base64 is sent in place of its path.",
        items: { type: "string", enum: names },
      },
    },
  };
}
