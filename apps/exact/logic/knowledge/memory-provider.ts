import type { MemoryProviderDescriptor, SettingsScope, SpaceMemoryConfig } from "@rakazo/contracts";
import {
  initialSettingsValues,
  keepsSavedSecrets,
  settingsFieldProblem,
  settingsSubmission,
  visibleSettingsFields,
} from "@rakazo/core/provider-settings-form";
import type { Sources, Store } from "../../app.contract.d.ts";
import { ApiError, KEPT, Refusal, reply, rpc, serverBase } from "../api/client.ts";

function target(store: Store, spaceId: string) {
  const scope: SettingsScope = spaceId ? "space" : "account";
  return {
    scope,
    options: { base: serverBase(store), token: store.get(KEPT.token), space: spaceId || null },
  };
}

async function providers(
  store: Store,
  options: ReturnType<typeof target>["options"],
): Promise<MemoryProviderDescriptor[] | null> {
  try {
    return await rpc(store, "memory/providers", undefined, { ...options, space: null });
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

function providerForm(provider: MemoryProviderDescriptor, saved: SpaceMemoryConfig | null) {
  return {
    id: provider.id,
    title: provider.displayName,
    fields: provider.fields.map((field, index) => ({
      id: String(index),
      key: field.key,
      label: field.label,
      kind: field.kind,
      placeholder: field.placeholder ?? "",
      description: field.description ?? "",
      initial: field.default ?? "",
      advanced: field.advanced ?? false,
      dependsOn: field.visibleWhen?.key ?? "",
      needsValue: field.visibleWhen?.equals === undefined,
      equals: field.visibleWhen?.equals ?? "",
      options: (field.options ?? []).map((option) => ({ key: option.value, title: option.label })),
    })),
    values: Object.entries(
      initialSettingsValues(provider.fields, saved?.provider === provider.id ? saved.settings : {}),
    ).map(([key, value]) => ({ key, value })),
  };
}

export const memoryProviderSources: Pick<Sources, "memoryProviderSettings" | "saveMemoryProvider"> =
  {
    memoryProviderSettings: async ([spaceId], store) => {
      const { scope, options } = target(store, spaceId);
      const listed = await providers(store, options);
      const saved =
        listed === null ? null : await rpc(store, "memory/providerConfig", { scope }, options);
      const canManage =
        !spaceId ||
        (listed !== null &&
          (await rpc(store, "spaces/members/list", { spaceId }, options)).canManage);
      const current = listed?.find((provider) => provider.id === saved?.provider);
      return {
        loaded: true,
        supported: listed !== null,
        spaceId,
        canManage,
        provider: saved?.provider ?? "",
        title: current?.displayName ?? "",
        connection: saved?.connectionLabel ?? "",
        revision: saved?.updatedAt ?? "",
        defaultScope: saved?.defaultMemoryScope ?? "isolated",
        providers: (listed ?? []).map((provider) => providerForm(provider, saved)),
      };
    },
    saveMemoryProvider: ([spaceId, kind, providerId, revision, wantedScope, fields], store) =>
      reply(async () => {
        const { scope, options } = target(store, spaceId);
        const saved = await rpc(store, "memory/providerConfig", { scope }, options);
        if (
          (saved?.updatedAt ?? "") !== revision ||
          (kind !== "connect" && saved?.provider !== providerId)
        )
          throw new Refusal("The memory provider changed. Open its settings again.");

        const checkSession = () => {
          if (options.token !== store.get(KEPT.token) || options.base !== serverBase(store))
            throw new Refusal("Sign in again before changing the memory provider.");
        };
        checkSession();

        if (kind === "disconnect") {
          await rpc(store, "memory/disconnectProvider", { scope }, options);
          return;
        }

        const defaultMemoryScope = wantedScope === "shared" ? "shared" : "isolated";
        if (kind === "scope") {
          await rpc(store, "memory/setDefaultScope", { scope, defaultMemoryScope }, options);
          return;
        }

        const provider = (await providers(store, options))?.find((item) => item.id === providerId);
        if (!provider) throw new Refusal("This memory provider is unavailable.");
        const values = Object.fromEntries(fields.map(({ key, value }) => [key, value]));
        const kept = keepsSavedSecrets(provider.fields, values, saved?.settings);
        for (const field of visibleSettingsFields(provider.fields, values)) {
          const problem = settingsFieldProblem(field, values, kept);
          if (problem) throw new Refusal(problem.message ?? `Check ${field.label}.`);
        }
        const form = settingsSubmission(provider.fields, values);
        checkSession();
        if (kind === "connect") {
          await rpc(
            store,
            "memory/connectProvider",
            { scope, provider: providerId, defaultMemoryScope, ...form },
            options,
          );
        } else {
          await rpc(
            store,
            "memory/updateProvider",
            { scope, expectedConnection: { provider: providerId, updatedAt: revision }, ...form },
            options,
          );
        }
      }),
  };
