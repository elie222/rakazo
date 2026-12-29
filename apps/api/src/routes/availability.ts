import { setOrganizationServerAvailability } from "../integrations/organization-server-spaces.js";
import { chooseForSpace, listOwnItems, setAvailability } from "../spaces/name-claims.js";
import { signalCapabilitiesChange } from "../spaces/organization-capabilities.js";
import type { RouterContext } from "./context.js";

export function availabilityRoutes(ctx: RouterContext) {
  const { deps, authed } = ctx;
  return {
    availability: {
      set: authed.availability.set.handler(async ({ context, input }) => {
        const shared =
          input.kind === "mcpServer"
            ? await setOrganizationServerAvailability(deps.prisma, context.actor, input)
            : null;
        if (!shared) return setAvailability(deps.prisma, context.actor, input);
        signalCapabilitiesChange(
          deps.prisma,
          deps.events,
          context.actor.spaceId,
          shared.organizationId,
        );
        return shared.availability;
      }),
      items: authed.availability.items.handler(({ context }) =>
        listOwnItems(deps.prisma, context.actor),
      ),
      chooseForSpace: authed.availability.chooseForSpace.handler(async ({ context, input }) => {
        await chooseForSpace(deps.prisma, context.actor, input);
        return { ok: true as const };
      }),
    },
  };
}
