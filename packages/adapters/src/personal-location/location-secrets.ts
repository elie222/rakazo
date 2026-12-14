/** The run hides these wherever it stores or shows text, with and without their sign. */
export function locationSecrets(...values: string[]) {
  return [...new Set(values.flatMap((value) => [value, value.replace(/^-/, "")]))];
}

/** A paused turn resumes with the location it already read, so the redactions come back too. */
export function savedLocationSecrets(toolName: string, content: unknown) {
  if (toolName !== "get_current_location" || !Array.isArray(content)) return [];
  for (const part of content as Array<{ type?: string; text?: string }>) {
    if (part.type !== "text" || !part.text) continue;
    try {
      const { latitude, longitude } = JSON.parse(part.text) as Record<string, unknown>;
      if (typeof latitude === "string" && typeof longitude === "string")
        return locationSecrets(latitude, longitude);
    } catch {
      // Not this tool's answer.
    }
  }
  return [];
}
