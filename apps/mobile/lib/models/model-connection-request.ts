import type { ModelRoleChoice } from "@rakazo/contracts";
import type { ChatModelChoice, ConnectableCliProvider, ModelProviderAuth } from "@rakazo/core";
import { isFirstModelConnection } from "@rakazo/core";
import type { Href } from "expo-router";
import type { SettingsTarget } from "../query/settings-target";
import { ACCOUNT_SETTINGS } from "../query/settings-target";

export type ModelConnectionRequest = {
  provider: string;
  /** The connection to manage, or null to add another one for the provider. */
  credentialId: string | null;
  /** Which auth mode to open directly when a provider supports both subscription sign-in and an API key. */
  auth?: ModelProviderAuth;
  /** Prefills an OpenAI-compatible endpoint, such as a hosted preset. */
  baseUrl?: string;
  /** Only the main model's empty first slot takes the new connection's model on connect. */
  makeDefault: boolean;
  /** Whose main model makeDefault sets: the account's, or a Space's override. */
  target: SettingsTarget;
  /**
   * Set when connecting fills a model slot; managing a connection leaves it unset.
   * May return the screen to continue in, such as the slot's picker for this connection.
   */
  onConnected?: (choice: ModelRoleChoice) => Promise<Href | undefined>;
  /**
   * Set when saving a connection here, by sign-in or key, continues in the screen that opened
   * this one: it gets the saved connection's id, and this screen returns there.
   */
  onSaved?: (credentialId: string) => void;
};

/** Connecting checks the key and a test request with the provider, which a slow one can stretch past the default RPC timeout. */
export const MODEL_CONNECT_TIMEOUT_MS = 60_000;

let nextId = 0;
const requests = new Map<string, ModelConnectionRequest>();

/** Ephemeral, owner-scoped connect requests; never serialized into links or storage. */
export function openModelConnection(request: ModelConnectionRequest): string {
  const id = String(++nextId);
  requests.set(id, request);
  return id;
}

export function modelConnectionRequest(id: string): ModelConnectionRequest | undefined {
  return requests.get(id);
}

export function closeModelConnection(id: string): void {
  requests.delete(id);
}

const CONNECT_CLI_KEY_PREFIX = "connect:";

export function connectableCliChoices(
  providers: readonly ConnectableCliProvider[] | undefined,
): ChatModelChoice[] | undefined {
  return providers?.map((item) => ({
    key: `${CONNECT_CLI_KEY_PREFIX}${item.provider}`,
    label: item.label,
    provider: item.provider,
  }));
}

/** Returns the connection screen href when `choice` is an unconnected local CLI provider row. */
export function connectableCliHref(
  choice: Pick<ChatModelChoice, "key" | "provider">,
  options: { needsModel?: boolean; credentialCount: number },
): Href | null {
  if (!choice.key.startsWith(CONNECT_CLI_KEY_PREFIX) || !choice.provider) return null;
  const requestId = openModelConnection({
    provider: choice.provider,
    credentialId: null,
    makeDefault: isFirstModelConnection("account", options.needsModel, options.credentialCount),
    target: ACCOUNT_SETTINGS,
  });
  return { pathname: "/model-connection", params: { requestId } };
}
