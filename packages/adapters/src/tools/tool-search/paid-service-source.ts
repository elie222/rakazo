import type { AdapterContext, PaidServiceProvider, ToolSearchHit } from "@autobots/adapter-kit";
import { bestEffort } from "@autobots/logging";
import { describePaidService, findPaidServices } from "../../payments/paid-service-tools.js";
import type { ToolSearchSource } from "./tool-search.js";

type ShownService = NonNullable<Awaited<ReturnType<typeof describePaidService>>>;

/** Paid lookups the deployment runs for the bot; service_call runs a hit and charges for it. */
export function paidServiceSource(
  provider: PaidServiceProvider,
  context: AdapterContext,
): ToolSearchSource {
  return {
    label: "paid services",
    async search(query, limit) {
      const services = await findPaidServices(provider, query.slice(0, 200), context);
      return { hits: services.slice(0, limit).map(serviceHit) };
    },
    async find(ids) {
      const services = await Promise.all(
        ids.map((name) =>
          bestEffort(
            `find_tool service ${name}`,
            findServiceByName(provider, name, context).then((service) => service ?? null),
          ),
        ),
      );
      return {
        hits: services.flatMap((service) => (service ? [serviceHit(service)] : [])),
        incomplete: services.includes(undefined),
      };
    },
  };
}

async function findServiceByName(
  provider: PaidServiceProvider,
  name: string,
  context: AdapterContext,
): Promise<ShownService | undefined> {
  const exactId = await describePaidService(provider, name, context);
  if (exactId || !name.trim()) return exactId;
  const names = await findPaidServices(provider, name.slice(0, 200), context);
  const exactName = name.trim().toLowerCase();
  return names.find((service) => service.name.toLowerCase() === exactName);
}

function serviceHit({ id, name, description, ...details }: ShownService): ToolSearchHit {
  return { id, name, description, next: "service_call", details };
}
