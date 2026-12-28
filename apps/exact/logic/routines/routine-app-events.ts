import { triggerConfigFields } from "@rakazo/core/routine-presets";
import type { Sources, Store } from "../../app.contract.d.ts";
import { KEPT, Refusal, reply, serverBase, serverRequest } from "../api/client.ts";

type Trigger = {
  app: string;
  event: string;
  label: string;
  configSchema?: Record<string, unknown>;
};
type Provider = { id: string; name: string; capabilities: { oauth: boolean }; triggers: Trigger[] };
type Account = { id: string; label: string; provider: string; app: string };

async function request<T>(store: Store, path: string, method: "GET" | "POST" = "GET"): Promise<T> {
  const response = await serverRequest(store, `/api/v1/triggers/${path}`, {
    method,
    redirect: "error",
  });
  if (!response.ok) throw new Refusal("Couldn’t load app events. Try again.");
  return response.json() as Promise<T>;
}

export const routineAppSources: Pick<
  Sources,
  "routineAppCatalog" | "routineAppEvents" | "beginRoutineConnection"
> = {
  routineAppCatalog: async ([enabled], store) => {
    if (!enabled) return { accounts: [], connect: [], more: false, fallback: [] };
    const [{ accounts }, { providers }] = await Promise.all([
      request<{ accounts: Account[] }>(store, "accounts"),
      request<{ providers: Provider[] }>(store, "providers"),
    ]);
    return {
      accounts: accounts.map(({ id, provider, app, label }) => ({
        id,
        provider,
        app,
        label: label || providers.find((p) => p.id === provider)?.name || "Connected account",
      })),
      connect: providers.filter((p) => p.capabilities.oauth).map(({ id, name }) => ({ id, name })),
      more: providers.some((p) => !p.capabilities.oauth),
      fallback: providers.flatMap((p) =>
        p.triggers.map((t) => ({ provider: p.id, ...eventChoice(t) })),
      ),
    };
  },
  routineAppEvents: async ([accounts], store) => {
    const apps = new Map(accounts.map((a) => [`${a.provider}:${a.app}`, a]));
    const responses = await Promise.allSettled(
      [...apps.values()].map(async ({ provider, app }) => {
        const params = new URLSearchParams({ provider, app });
        const { triggers } = await request<{ triggers: Trigger[] }>(store, `types?${params}`);
        return triggers
          .filter((t) => t.app.toLowerCase() === app.toLowerCase())
          .map((t) => ({ provider, ...eventChoice(t), app }));
      }),
    );
    // Some connected apps only advertise static events on the providers endpoint.
    return responses.flatMap((r) => (r.status === "fulfilled" ? r.value : []));
  },
  beginRoutineConnection: async ([provider], store) => {
    let url = "";
    const { error } = await reply(async () => {
      const base = serverBase(store);
      const token = store.get(KEPT.token);
      const space = store.get(KEPT.space);
      if (!token || !provider) throw new Refusal("Sign in to connect an account.");
      const result = await request<{ authorizationUrl: string }>(
        store,
        `oauth/${encodeURIComponent(provider)}/begin`,
        "POST",
      );
      const target = new URL(result.authorizationUrl);
      if (target.protocol !== "https:" || target.username || target.password)
        throw new Refusal("The app returned an invalid sign-in address.");
      if (
        token === store.get(KEPT.token) &&
        base === serverBase(store) &&
        space === store.get(KEPT.space)
      )
        url = target.href;
    });
    return { url, error };
  },
};

function eventChoice(t: Trigger) {
  return {
    app: t.app,
    event: t.event,
    label: t.label,
    fields: triggerConfigFields(t.configSchema).map((field) => ({
      name: field.name,
      label: field.label,
      description: field.description ?? "",
      kind: field.type,
      required: field.required,
      choices: [] as string[],
    })),
  };
}
