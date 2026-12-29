import { ConnectionSetupError } from "@rakazo/contracts";
import { parse as parseYaml } from "yaml";

/** OpenAPI documents may be published as JSON or YAML; JSON is tried first. */
export function parseOpenApiText(text: string): Record<string, unknown> {
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    try {
      // Without duplicate-key checks large mappings parse in linear time; the last key wins, as
      // with JSON.parse. Warnings would print document excerpts outside the logger.
      const parsed: unknown = parseYaml(text, { uniqueKeys: false, logLevel: "error" });
      // An anchor that refers to its own ancestor parses into a circular object.
      document = isCircular(parsed) ? undefined : parsed;
    } catch {
      document = undefined;
    }
  }
  if (!document || typeof document !== "object" || Array.isArray(document)) {
    throw new ConnectionSetupError("OpenAPI document is not valid JSON or YAML");
  }
  return document as Record<string, unknown>;
}

/** Iterative depth-first walk; shared (non-circular) nodes are visited once. */
function isCircular(root: unknown): boolean {
  const open = new Set<object>();
  const finished = new Set<object>();
  const stack: Array<[object, Iterator<unknown>]> = [];
  const enter = (value: unknown): boolean => {
    if (!value || typeof value !== "object" || finished.has(value)) return false;
    if (open.has(value)) return true;
    open.add(value);
    stack.push([value, Object.values(value)[Symbol.iterator]()]);
    return false;
  };
  if (enter(root)) return true;
  while (stack.length > 0) {
    const [node, children] = stack[stack.length - 1]!;
    const next = children.next();
    if (!next.done) {
      if (enter(next.value)) return true;
      continue;
    }
    stack.pop();
    open.delete(node);
    finished.add(node);
  }
  return false;
}
