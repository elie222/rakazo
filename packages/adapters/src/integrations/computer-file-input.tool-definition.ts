/** Replaces a provider's own file reference in a connector tool's input schema. */
export function computerFileInputSchema(description: unknown): Record<string, unknown> {
  const path = "Path of a file on your computer.";
  return {
    type: "string",
    description: typeof description === "string" && description ? `${description} ${path}` : path,
  };
}
