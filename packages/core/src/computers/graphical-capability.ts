/**
 * Decide whether graphical computer/browser tools may be offered for a run.
 * The `desktop` kind is reserved for the Electron "Use this computer" bridge,
 * so it is always excluded even if a provider advertises graphical capability.
 */
export function isGraphicalComputerAllowed(input: {
  computerKind: string | null | undefined;
  providerGraphical: boolean;
}): boolean {
  if (input.computerKind === "desktop") return false;
  return input.providerGraphical === true;
}

/**
 * Validate that a screen gateway bind address is restricted to loopback
 * for host-native (Docker-free) graphical computers.
 */
export function isLoopbackBindAddress(raw: string | null | undefined): boolean {
  const value = raw?.trim().toLowerCase();
  return value === "127.0.0.1" || value === "localhost" || value === "::1" || value === "[::1]";
}
