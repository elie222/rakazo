import type { LocalComputerResources } from "@rakazo/contracts";
import { LocalComputerResourcesSchema } from "@rakazo/contracts";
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

type LocalComputerResourcesState = {
  defaults: LocalComputerResources;
  inheritedCount: number;
  overriddenMemoryGb: number;
  hostMemoryGb: number;
};

function localResourcesRequestBody(input: unknown): { body: object; save: boolean } {
  if (input === undefined) return { body: {}, save: false };
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new Error("Invalid local computer resources");
  }
  const record = input as Record<string, unknown>;
  if (Object.keys(record).some((key) => key !== "resources")) {
    throw new Error("Invalid local computer resources");
  }
  if (record.resources === undefined) return { body: {}, save: false };
  if (record.resources === null) return { body: { resources: null }, save: true };
  const resources = LocalComputerResourcesSchema.safeParse(record.resources);
  if (!resources.success) throw new Error("Invalid local computer resources");
  return { body: { resources: resources.data }, save: true };
}

function parseLocalComputerResourcesState(value: unknown): LocalComputerResourcesState | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const defaults = LocalComputerResourcesSchema.safeParse(record.defaults);
  const { inheritedCount, overriddenMemoryGb, hostMemoryGb } = record;
  if (
    !defaults.success ||
    typeof inheritedCount !== "number" ||
    !Number.isSafeInteger(inheritedCount) ||
    inheritedCount < 0 ||
    typeof overriddenMemoryGb !== "number" ||
    !Number.isFinite(overriddenMemoryGb) ||
    overriddenMemoryGb < 0 ||
    typeof hostMemoryGb !== "number" ||
    !Number.isFinite(hostMemoryGb) ||
    hostMemoryGb < 0
  ) {
    return null;
  }
  // Only these fields leave main: a server response can never carry the token to the page.
  return { defaults: defaults.data, inheritedCount, overriddenMemoryGb, hostMemoryGb };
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
  const { body, save } = localResourcesRequestBody(input);
  const response = await request(`${origin}${LOCAL_COMPUTER_RESOURCES_PATH}`, {
    method: "POST",
    headers: { "content-type": "application/json", [LOCAL_SETTINGS_TOKEN_HEADER]: target.token },
    body: JSON.stringify(body),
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
  const state = parseLocalComputerResourcesState(payload);
  if (state === null) throw new Error("Invalid local computer resources response");
  return state;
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
