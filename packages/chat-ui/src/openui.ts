/** True for a fence whose info string names OpenUI (```openui, ```OpenUI title="x"). */
export function isOpenUiFence(info: string | undefined | null): boolean {
  return (info ?? "").trim().split(/\s+/)[0]?.toLowerCase() === "openui";
}

/**
 * Extract the top-level assignment names from a compact line-based OpenUI block
 * (e.g. `root = Stack([kpis, chart])`). Blank lines and comment lines are ignored.
 */
export function extractOpenUiDeclarations(source: string): string[] {
  const names: string[] = [];
  for (const rawLine of source.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith("//")) continue;
    const match = /^([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    if (match?.[1]) names.push(match[1]);
  }
  return names;
}

/**
 * True when an OpenUI block has a `root` declaration and is non-empty,
 * suitable for attempting display-only rendering instead of plain code fallback.
 */
export function isRenderableOpenUiBlock(source: string): boolean {
  return extractOpenUiDeclarations(source).includes("root");
}
