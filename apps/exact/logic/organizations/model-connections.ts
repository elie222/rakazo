import {
  OrganizationModelConnectInputSchema,
  organizationModelProviders,
} from "@rakazo/contracts/model-connections";
import { sanitizeModelConnectionError } from "@rakazo/core/model-connection-error";
import type { Sources } from "../../app.contract.d.ts";
import { ApiError, Refusal, reply, rpc } from "../api/client.ts";
import { connectableProviders } from "../models/providers.ts";

import { organizationRequest } from "./scope.ts";

export const organizationModelSources: Pick<
  Sources,
  "organizationModels" | "addOrganizationModel" | "removeOrganizationModel"
> = {
  organizationModels: async ([scope], store) => {
    if (!scope.spaceId)
      return { scope, loaded: false, canManage: false, connections: [], providers: [] };
    const request = organizationRequest(store, scope);
    const data = await rpc(store, "models/organizationConnections/available", undefined, request);
    const catalog = data.canManage ? await rpc(store, "models/list", undefined, request) : [];
    // A browser sign-in to a member's CLI is never an organization key.
    const providers = connectableProviders(catalog.filter((entry) => !entry.cliRuntime));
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
      const request = organizationRequest(store, scope);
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
      await rpc(
        store,
        "models/organizationConnections/remove",
        { id },
        organizationRequest(store, scope),
      );
    });
    return { ...result, scope, created: false };
  },
};
