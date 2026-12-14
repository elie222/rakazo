/** Server settings shared by the API and worker. Calls require an explicit opt-in. */
export function phoneCallSettings(source: Record<string, string | undefined> = {}) {
  return { phoneCallsEnabled: source.PHONE_CALLS_ENABLED === "true" };
}
