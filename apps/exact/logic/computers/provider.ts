import type { ComputerProviderSettings } from "@rakazo/contracts";
import { safeComputerProviderProblem } from "@rakazo/contracts/computer";
import { initialSettingsValues } from "@rakazo/core/provider-settings-form";
import type { Args, Sources, Store } from "../../app.contract.d.ts";
import { ApiError, KEPT, Refusal, reply, rpc, serverBase } from "../api/client.ts";
import { keptProfile } from "../auth/session.ts";

type Scope = Args<"computerProviderSettings">[0];

export function computerSettingsRequest(store: Store, scope: Scope) {
  const token = store.get(KEPT.token);
  if (!token || serverBase(store) !== scope.server || keptProfile(store).email !== scope.email)
    throw new Refusal("Your sign-in changed. Try again.");
  return { base: scope.server, token, space: null };
}

function providerForm(settings: ComputerProviderSettings) {
  return settings.providers.map((provider) => {
    const saved = provider.id === settings.provider;
    return {
      id: provider.id,
      title: provider.displayName,
      signIn: provider.capabilities.signIn,
      status: saved ? (settings.signedIn ?? "") : "",
      fields: provider.fields.map((field) => ({
        key: field.key,
        label: field.label,
        kind: field.kind,
        required: field.required,
        destination: field.destination ?? "",
        saved: saved && Boolean(settings.savedSecrets[field.key]),
        placeholder: field.placeholder ?? "",
        choices: (field.options ?? []).map((option) => ({
          key: option.value,
          title: option.label,
        })),
      })),
      values: Object.entries(
        initialSettingsValues(provider.fields, saved ? settings.values : {}),
      ).map(([key, value]) => ({ key, value })),
    };
  });
}

export const computerProviderSources: Pick<
  Sources,
  "computerProviderSettings" | "saveComputerProvider" | "prepareComputerProviderSignIn"
> = {
  computerProviderSettings: async ([scope], store) => {
    const request = computerSettingsRequest(store, scope);
    try {
      const settings = await rpc(store, "computerProvider/account/get", undefined, request);
      return {
        scope,
        loaded: true,
        provider: settings.provider,
        providers: providerForm(settings),
      };
    } catch (error) {
      if (error instanceof ApiError && error.status === 404)
        return { scope, loaded: true, provider: "default", providers: [] };
      throw error;
    }
  },
  saveComputerProvider: async ([scope, provider, values], store) => {
    const result = await reply(async () => {
      const request = computerSettingsRequest(store, scope);
      try {
        await rpc(
          store,
          "computerProvider/account/update",
          {
            provider,
            values: Object.fromEntries(values.map(({ key, value }) => [key, value.trim()])),
          },
          { ...request, timeout: 25_000 },
        );
      } catch (error) {
        if (error instanceof ApiError && error.code !== "UNREACHABLE") {
          throw new Refusal(safeComputerProviderProblem(error.message));
        }
        throw error;
      }
    });
    return { ...result, scope, url: "" };
  },
  prepareComputerProviderSignIn: async ([scope, provider], store) => {
    let url = "";
    const result = await reply(async () => {
      const request = computerSettingsRequest(store, scope);
      const started = await rpc(
        store,
        "computerProvider/account/signIn/begin",
        { provider },
        request,
      );
      if (computerSettingsRequest(store, scope).token !== request.token)
        throw new Refusal("Your sign-in changed. Try again.");
      const address = new URL(started.url);
      if (address.protocol !== "https:" || address.username || address.password)
        throw new Refusal("Could not start signing in.");
      url = address.href;
    });
    return { ...result, scope, url };
  },
};
