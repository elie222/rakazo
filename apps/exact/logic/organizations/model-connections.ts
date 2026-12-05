import {
  OrganizationModelConnectInputSchema,
  organizationModelProviders,
} from "@rakazo/contracts/model-connections";
import { sanitizeModelConnectionError } from "@rakazo/core/model-connection-error";
import type { Result, Sources, Store } from "../../app.contract.d.ts";
import { ApiError, KEPT, Refusal, reply, rpc, serverBase } from "../api/client.ts";
import { keptProfile } from "../auth/session.ts";
import { connectableProviders } from "../models/providers.ts";

type Scope = Result<"organizationModels">["scope"];

function requestFor(store: Store, scope: Scope) {
  const token = store.get(KEPT.token);
  if (
    !token ||
    !scope.spaceId ||
    serverBase(store) !== scope.server ||
    keptProfile(store).email !== scope.email
  )
    throw new Refusal("Your sign-in changed. Try again.");
  return { space: scope.spaceId, base: scope.server, token };
}

export const organizationModelSources: Pick<
  Sources,
  "organizationModels" | "addOrganizationModel" | "removeOrganizationModel"
> = {
  organizationModels: async ([scope], store) => {
    if (!scope.spaceId)
      return { scope, loaded: false, canManage: false, connections: [], providers: [] };
    const request = requestFor(store, scope);
    const data = await rpc(store, "models/organizationConnections/available", undefined, request);
    const catalog = data.canManage ? await rpc(store, "models/list", undefined, request) : [];
    const providers = connectableProviders(catalog);
    const customEndpoints = new Set(
      catalog.filter((entry) => entry.endpointPresets !== undefined).map((entry) => entry.provider),
    );
    return {
      scope,
      loaded: true,
      canManage: data.canManage,
      connections: data.connections.map(({ id, label }) => ({ key: id, title: label })),
      providers: organizationModelProviders(
        providers.map((provider) => ({ ...provider, id: provider.provider })),
      ).map(({ id, name }) => ({
        key: id,
        title: name,
        customEndpoint: customEndpoints.has(id),
      })),
    };
  },
  addOrganizationModel: async ([scope, draft], store) => {
    const result = await reply(async () => {
      const request = requestFor(store, scope);
      const form = OrganizationModelConnectInputSchema.safeParse({
        ...draft,
        baseUrl: draft.baseUrl.trim() || undefined,
      });
      if (!form.success) throw new Refusal("Check the model settings and try again.");
      try {
        await rpc(store, "models/organizationConnections/create", form.data, {
          ...request,
          timeout: 60_000,
        });
      } catch (error) {
        if (error instanceof ApiError || error instanceof Refusal)
          throw new Refusal(sanitizeModelConnectionError(error.message, [form.data.apiKey]));
        throw error;
      }
    });
    return { ...result, scope, created: result.error === "" };
  },
  removeOrganizationModel: async ([scope, id], store) => {
    const result = await reply(async () => {
      await rpc(store, "models/organizationConnections/remove", { id }, requestFor(store, scope));
    });
    return { ...result, scope, created: false };
  },
};
