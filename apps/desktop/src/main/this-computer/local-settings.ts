import {
  LOCAL_COMPUTER_HOST_PATH,
  LOCAL_SETTINGS_TOKEN_HEADER,
} from "@rakazo/contracts/local-settings";
import { isLoopbackHost } from "@rakazo/contracts/network-host";

/** Called by native main only after the local host permission flow. Never exposes the token. */
export async function saveLocalComputerHost(
  target: { origin: string; token: string },
  computerHost: "docker" | "this-mac",
  request: typeof fetch,
  options?: HostSaveOptions,
): Promise<void> {
  const url = new URL(target.origin);
  if (
    url.origin !== target.origin ||
    !["http:", "https:"].includes(url.protocol) ||
    !isLoopbackHost(url.hostname)
  ) {
    throw new Error("Invalid local settings target");
  }
  const response = await request(`${target.origin}${LOCAL_COMPUTER_HOST_PATH}`, {
    method: "POST",
    headers: { "content-type": "application/json", [LOCAL_SETTINGS_TOKEN_HEADER]: target.token },
    body: JSON.stringify(
      options?.newGrant === true ? { computerHost, newGrant: true } : { computerHost },
    ),
    credentials: "omit",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error("Could not save local computer choice");
}

type ComputerHost = "docker" | "this-mac";
export type HostSaveOptions = { newGrant?: boolean };

/** Saves the host choice for the running app-managed instance, fresh-grant mark included. */
export function createHostChoiceSaver(deps: {
  target: () => Promise<{ origin: string; token: string } | null>;
  matchesDesiredStack: () => Promise<boolean>;
  request: typeof fetch;
  unavailable: () => Error;
}): (computerHost: ComputerHost, options?: HostSaveOptions) => Promise<void> {
  return async (computerHost, options) => {
    const target = await deps.target();
    if (!target || !(await deps.matchesDesiredStack())) throw deps.unavailable();
    await saveLocalComputerHost(target, computerHost, deps.request, options);
  };
}

let revokeGeneration = 0;

/** How many times local computer access was revoked in this process. */
export function localComputerRevokeGeneration(): number {
  return revokeGeneration;
}

/**
 * Saves the local computer choice in the order chosen, so a grant still saving never overwrites a
 * later revoke. `revoke` ends native access at once; the save follows it, so a slow server never
 * prolongs access, and `settled` runs whether or not either part fails. A fresh grant's mark stays
 * with that queued save. Revoke advances a generation before it ends native access, so a grant
 * whose save is still pending can see the revoke and leave native access off.
 */
export function createLocalComputerChoice(deps: {
  save: (computerHost: ComputerHost, options?: HostSaveOptions) => Promise<void>;
  revoke: () => Promise<void> | undefined;
  settled: () => void;
}) {
  let saves: Promise<unknown> = Promise.resolve();
  const persist = (computerHost: ComputerHost, options?: HostSaveOptions) => {
    const saving = saves.catch(() => undefined).then(() => deps.save(computerHost, options));
    saves = saving;
    return saving;
  };
  return {
    persist,
    async revoke() {
      revokeGeneration += 1;
      const results = await Promise.allSettled([deps.revoke(), persist("docker")]);
      deps.settled();
      for (const result of results) if (result.status === "rejected") throw result.reason;
    },
  };
}
