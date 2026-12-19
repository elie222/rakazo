import type { SandboxKindCapabilities } from "@rakazo/adapter-kit";
import { DEFAULT_COMPUTER_SCREEN } from "@rakazo/core";
import { computerProviders, isKnownSandboxKind, knownSandboxKinds } from "../computer-providers.js";

export type { KnownSandboxKind } from "../computer-providers.js";
export { isKnownSandboxKind, knownSandboxKinds };

/** A stored kind no provider declares anymore reads as a plain remote Linux computer. */
const UNDECLARED_KIND_CAPABILITIES: SandboxKindCapabilities = {
  terminal: false,
  inPlaceUpdate: true,
  forceRestart: false,
  nativeShell: false,
  runsOnUserMachine: false,
  screen: DEFAULT_COMPUTER_SCREEN,
  serverHomeMount: "never",
  serverOwnsStoredTeamHome: false,
  storedHomeIsBackup: false,
};

/**
 * Read by the computer's own kind, never from the deployment's provider: one deployment can
 * run computers of several kinds.
 */
export function sandboxKindCapabilities(kind: string | null | undefined): SandboxKindCapabilities {
  return isKnownSandboxKind(kind)
    ? computerProviders[kind].capabilities
    : UNDECLARED_KIND_CAPABILITIES;
}

export function sandboxKindsWhere(
  matches: (capabilities: SandboxKindCapabilities) => boolean,
): string[] {
  return knownSandboxKinds.filter((kind) => matches(computerProviders[kind].capabilities));
}

/** Providers operators can use for disposable workspaces, excluding the test double. */
export const supportedDevSandboxProviders = knownSandboxKinds
  .filter((kind) => kind !== "fake" && computerProviders[kind].capabilities.devSandboxes)
  .map((kind) => computerProviders[kind].settings?.displayName ?? kind);
