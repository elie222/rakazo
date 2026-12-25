import type { ConnectorTool } from "@rakazo/adapter-kit";

// Pi forwards these names to OpenAI Responses, whose function-name contract is
// ^[a-zA-Z0-9_-]+$ with a maximum length of 64 characters.
const AGENT_TOOL_NAME_PATTERN = /^[a-zA-Z0-9_-]+$/;
const MAX_AGENT_TOOL_NAME_LENGTH = 64;
const FALLBACK_AGENT_TOOL_NAME = "connector_tool";

/**
 * Normalize connector names only at the boundary where they are exposed to Pi.
 * Connector execution continues to use the original name captured by toAgentTool.
 */
export function normalizeAgentToolName(name: string): string {
  if (isProviderSafeAgentToolName(name)) return name;
  const normalized = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return (normalized || FALLBACK_AGENT_TOOL_NAME).slice(0, MAX_AGENT_TOOL_NAME_LENGTH);
}

/**
 * Existing valid names are reserved first so sanitizing a connector cannot
 * rename or shadow a builtin tool with the same valid name.
 */
export function normalizeAgentToolNames(tools: readonly ConnectorTool[]): string[] {
  const reservedValidNames = new Set(
    tools.filter((tool) => isProviderSafeAgentToolName(tool.name)).map((tool) => tool.name),
  );
  const usedNames = new Set<string>();

  return tools.map((tool) => {
    const base = normalizeAgentToolName(tool.name);
    const originalIsValid = isProviderSafeAgentToolName(tool.name);
    let candidate = base;

    if (usedNames.has(candidate) || (!originalIsValid && reservedValidNames.has(candidate))) {
      candidate = withToolNameSuffix(base, stableToolNameHash(tool.name));
    }

    let suffix = 2;
    while (usedNames.has(candidate) || (!originalIsValid && reservedValidNames.has(candidate))) {
      candidate = withToolNameSuffix(base, `${stableToolNameHash(tool.name)}_${suffix}`);
      suffix += 1;
    }

    usedNames.add(candidate);
    return candidate;
  });
}

function isProviderSafeAgentToolName(name: string): boolean {
  return AGENT_TOOL_NAME_PATTERN.test(name) && name.length <= MAX_AGENT_TOOL_NAME_LENGTH;
}

function withToolNameSuffix(base: string, suffix: string): string {
  const suffixWithSeparator = `_${suffix}`;
  const prefixLength = Math.max(1, MAX_AGENT_TOOL_NAME_LENGTH - suffixWithSeparator.length);
  return `${base.slice(0, prefixLength)}${suffixWithSeparator}`;
}

function stableToolNameHash(name: string): string {
  let hash = 2166136261;
  for (const character of name) {
    hash ^= character.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

export function canonicalTools(toolDefs: readonly ConnectorTool[]) {
  // Registration order is incidental. Canonicalize before allocating collision suffixes
  // so both provider-visible names and JSON schema serialization stay stable.
  const canonicalJson = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonicalJson);
    if (value && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([key, item]) => [key, canonicalJson(item)]),
      );
    }
    return value;
  };
  // Only colliding names need the full canonical tie-breaker.
  const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const namesSeen = new Set<string>();
  const collisions = new Set<string>();
  for (const tool of toolDefs) {
    if (namesSeen.has(tool.name)) collisions.add(tool.name);
    namesSeen.add(tool.name);
  }
  return toolDefs
    .map((tool) => ({
      tool: {
        ...tool,
        inputSchema: canonicalJson(tool.inputSchema) as Record<string, unknown>,
      },
      key: collisions.has(tool.name) ? JSON.stringify(canonicalJson(tool)) : "",
    }))
    .sort(
      (a, b) =>
        Number(Boolean(a.tool.route)) - Number(Boolean(b.tool.route)) ||
        compare(a.tool.name, b.tool.name) ||
        compare(a.key, b.key),
    )
    .map(({ tool }) => tool);
}
||||||| cb37d403cc (Continue unfinished work from a run checklist (#10484))

export function canonicalTools(toolDefs: readonly ConnectorTool[]) {
  // Registration order is incidental. Canonicalize before allocating collision suffixes
  // so both provider-visible names and JSON schema serialization stay stable.
  const canonicalJson = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonicalJson);
    if (value && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([key, item]) => [key, canonicalJson(item)]),
      );
    }
    return value;
  };
  // Only colliding names need the full canonical tie-breaker.
  const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const namesSeen = new Set<string>();
  const collisions = new Set<string>();
  for (const tool of toolDefs) {
    if (namesSeen.has(tool.name)) collisions.add(tool.name);
    namesSeen.add(tool.name);
  }
  return toolDefs
    .map((tool) => ({
      tool: {
        ...tool,
        inputSchema: canonicalJson(tool.inputSchema) as Record<string, unknown>,
      },
      key: collisions.has(tool.name) ? JSON.stringify(canonicalJson(tool)) : "",
    }))
    .sort((a, b) => compare(a.tool.name, b.tool.name) || compare(a.key, b.key))
    .map(({ tool }) => tool);
}
