import type { LocalComputerResourcesState } from "@rakazo/contracts";
import {
  LocalComputerResourcesRequestSchema,
  LocalComputerResourcesStateSchema,
} from "@rakazo/contracts";
import {
  LOCAL_COMPUTER_HOST_PATH,
  LOCAL_COMPUTER_RESOURCES_PATH,
  LOCAL_SETTINGS_TOKEN_HEADER,
} from "@rakazo/contracts/local-settings";
import { isLoopbackHost } from "@rakazo/contracts/network-host";

function localSettingsOrigin(origin: string): string {
  const url = new URL(origin);
  if (
    url.origin !== origin ||
    !["http:", "https:"].includes(url.protocol) ||
    !isLoopbackHost(url.hostname)
  ) {
    throw new Error("Invalid local settings target");
  }
  return url.origin;
}

/** Called by native main only after the local host permission flow. Never exposes the token. */
export async function saveLocalComputerHost(
  target: { origin: string; token: string },
  computerHost: "docker" | "this-mac",
  request: typeof fetch,
): Promise<void> {
  const origin = localSettingsOrigin(target.origin);
  const response = await request(`${origin}${LOCAL_COMPUTER_HOST_PATH}`, {
    method: "POST",
    headers: { "content-type": "application/json", [LOCAL_SETTINGS_TOKEN_HEADER]: target.token },
    body: JSON.stringify({ computerHost }),
    credentials: "omit",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error("Could not save local computer choice");
}

/**
 * Native main's private bridge to the local instance's resource defaults. `{}` reads,
 * `{ resources }` saves and `{ resources: null }` resets. Null means the local instance does not
 * offer local resources; the token is sent only over loopback and never returned.
 */
export async function requestLocalComputerResources(
  target: { origin: string; token: string },
  input: unknown,
  request: typeof fetch,
): Promise<LocalComputerResourcesState | null> {
  const origin = localSettingsOrigin(target.origin);
  const parsed = LocalComputerResourcesRequestSchema.safeParse(input === undefined ? {} : input);
  if (!parsed.success) throw new Error("Invalid local computer resources");
  const save = parsed.data.resources !== undefined;
  const response = await request(`${origin}${LOCAL_COMPUTER_RESOURCES_PATH}`, {
    method: "POST",
    headers: { "content-type": "application/json", [LOCAL_SETTINGS_TOKEN_HEADER]: target.token },
    body: JSON.stringify(parsed.data),
    credentials: "omit",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (
    response.status === 403 ||
    response.status === 404 ||
    response.status === 405 ||
    response.status === 501
  ) {
    return null;
  }
  if (!response.ok) {
    throw new Error(
      save ? "Could not save local computer resources" : "Could not load local computer resources",
    );
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new Error("Invalid local computer resources response");
  }
  const state = LocalComputerResourcesStateSchema.safeParse(payload);
  if (!state.success) throw new Error("Invalid local computer resources response");
  return state.data;
}

type ComputerHost = "docker" | "this-mac";

/**
 * Saves the local computer choice in the order chosen, so a grant still saving never overwrites a
 * later revoke. `revoke` ends native access at once; the save follows it, so a slow server never
 * prolongs access, and `settled` runs whether or not either part fails.
 */
export function createLocalComputerChoice(deps: {
  save: (computerHost: ComputerHost) => Promise<void>;
  revoke: () => Promise<void> | undefined;
  settled: () => void;
}) {
  let saves: Promise<unknown> = Promise.resolve();
  const persist = (computerHost: ComputerHost) => {
    const saving = saves.catch(() => undefined).then(() => deps.save(computerHost));
    saves = saving;
    return saving;
  };
  return {
    persist,
    async revoke() {
      const results = await Promise.allSettled([deps.revoke(), persist("docker")]);
      deps.settled();
      for (const result of results) if (result.status === "rejected") throw result.reason;
    },
  };
}
