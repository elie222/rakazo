export type SearchableMcpPreset = {
  id: string;
  name: string;
  description?: string | null;
  category?: string | null;
  tags?: readonly string[];
};

export type FilteredMcpPreset<T extends SearchableMcpPreset> = T & {
  connected: boolean;
};

/**
 * Filter and annotate MCP source presets for catalog search:
 * matches case-insensitively across id, name, description, category, and tags,
 * and marks entries already present in `connectedIds` (placing connected items first).
 */
export function filterMcpSourcePresets<T extends SearchableMcpPreset>(
  presets: readonly T[],
  options?: {
    query?: string | null;
    connectedIds?: ReadonlySet<string> | readonly string[];
  },
): FilteredMcpPreset<T>[] {
  const query = options?.query?.trim().toLowerCase() ?? "";
  const connected =
    options?.connectedIds instanceof Set
      ? options.connectedIds
      : new Set(options?.connectedIds ?? []);

  const matches = presets.filter((preset) => {
    if (!query) return true;
    const haystack = [
      preset.id,
      preset.name,
      preset.description ?? "",
      preset.category ?? "",
      ...(preset.tags ?? []),
    ]
      .join(" ")
      .toLowerCase();
    return haystack.includes(query);
  });

  return matches
    .map((preset) => ({
      ...preset,
      connected: connected.has(preset.id),
    }))
    .sort((a, b) => Number(b.connected) - Number(a.connected) || a.name.localeCompare(b.name));
}
