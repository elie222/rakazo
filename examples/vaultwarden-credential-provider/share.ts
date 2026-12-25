// Guided setup for a single unlocked Bitwarden CLI profile. Only the CLI has its session key.
import path from "node:path";
import type { AccountConfig, GatewayConfig } from "./bw.ts";
import { ID, parseBwJson, runBw } from "./bw.ts";

type Collection = { id: string; organizationId: string; name: string };
type Grant = { collectionId: string; bots: "any" | string[] };
export type Profile = { server: string; userId: string; grant?: Grant };

function currentAccount(): AccountConfig {
  const localPath = (key: string) => {
    const value = process.env[key];
    return value ? path.resolve(value) : undefined;
  };
  return {
    id: "shared",
    server: "",
    sessionEnv: "BW_SESSION",
    dataDir: localPath("BITWARDENCLI_APPDATA_DIR"),
    caCertFile: localPath("NODE_EXTRA_CA_CERTS"),
  };
}

export async function activeProfile(bw: string, paired?: Profile): Promise<Profile> {
  const raw = await runBw(bw, "", currentAccount(), ["status"]);
  const { status, serverUrl, userId } = parseBwJson<{
    status: string;
    serverUrl: string | null;
    userId: string;
  }>(raw, "status");
  if (
    status !== "unlocked" ||
    typeof userId !== "string" ||
    !ID.test(userId) ||
    (serverUrl !== null && !URL.canParse(serverUrl))
  )
    throw new Error("Unlock the Bitwarden CLI and check its server before sharing.");
  // The CLI reports null for its default cloud server. Keep that distinct from an absent field.
  const server = serverUrl ?? "default";
  if (paired && (paired.userId !== userId || paired.server !== server))
    throw new Error("Unlock the originally paired account.");
  return { server, userId };
}

// A failed CLI command must not leave a sibling running when the next sync starts.
export async function profileCommands<T extends unknown[]>(commands: [...T]) {
  try {
    return await Promise.all(commands);
  } catch (error) {
    await Promise.allSettled(commands);
    throw error;
  }
}

/** Sync first, including on fills. Losing access to a collection must also stop old references. */
export async function sharedCollections(bw: string, profile: Profile) {
  const account = { ...currentAccount(), server: profile.server };
  const run = (args: string[]) => runBw(bw, "", account, args);
  // Both consult the dedicated CLI profile. Neither result authorizes a read on its own.
  await profileCommands([activeProfile(bw, profile), run(["sync", "--force"])]);
  const raw = await run(["list", "collections"]);
  const collections = parseBwJson<Collection[]>(raw, "collections");
  const visible = collections.filter(
    (c) =>
      typeof c.name === "string" &&
      c.name.trim() &&
      typeof c.id === "string" &&
      ID.test(c.id) &&
      typeof c.organizationId === "string" &&
      ID.test(c.organizationId),
  );
  return { account, visible };
}

export async function collectionChoices(bw: string, account: AccountConfig, visible: Collection[]) {
  const raw = await runBw(bw, "", account, ["list", "organizations"]);
  const organizations = parseBwJson<{ id: string; name: string }[]>(raw, "organizations");
  const names = new Map(organizations.map((org) => [org.id, org.name]));
  return visible.map(({ id, name, organizationId }) => ({
    id,
    name: [names.get(organizationId)?.trim(), name.trim()]
      .filter(Boolean)
      .join(" / ")
      .slice(0, 200),
  }));
}

export function parseGrant(body: Buffer): Grant | undefined {
  let value: Grant;
  try {
    value = JSON.parse(body.toString("utf8"));
  } catch {
    return undefined;
  }
  const { collectionId, bots } = value ?? {};
  if (
    typeof collectionId !== "string" ||
    !ID.test(collectionId) ||
    !(
      bots === "any" ||
      (Array.isArray(bots) &&
        bots.length > 0 &&
        bots.length <= 100 &&
        bots.every((id) => typeof id === "string" && ID.test(id)))
    )
  )
    return undefined;
  return { collectionId, bots };
}

export function readOnlyConfig(
  account: AccountConfig,
  collection: Collection,
  bots: Grant["bots"],
): GatewayConfig {
  return {
    accounts: [account],
    rules: [
      {
        account: account.id,
        mode: "ro",
        bots,
        collections: [collection.id],
        organizationId: collection.organizationId,
      },
    ],
  };
}
