/**
 * The desktop app's global local computer resources summary. Shared by the settings query and
 * live change signals, without pulling the settings UI into the shell.
 */
export const GLOBAL_LOCAL_RESOURCES_KEY = ["localResources", "global"] as const;

/** True only for that exact cached query key. */
export function isGlobalLocalResourcesKey(queryKey: readonly unknown[]): boolean {
  return (
    queryKey.length === GLOBAL_LOCAL_RESOURCES_KEY.length &&
    GLOBAL_LOCAL_RESOURCES_KEY.every((part, index) => queryKey[index] === part)
  );
}
