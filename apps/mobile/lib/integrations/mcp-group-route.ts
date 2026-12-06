/**
 * compat-shim(after v0.20.0): a server from before groups answers 404 with no
 * procedure code. Any other failure stays visible.
 */
export function mcpGroupsRouteMissing(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const failed = error as { status?: unknown; code?: unknown };
  return failed.status === 404 && typeof failed.code !== "string";
}
