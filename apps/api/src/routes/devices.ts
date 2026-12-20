import {
  claimDeviceWork,
  pairedPhone,
  phoneState,
  reportPhoneCapability,
  setPhoneAlias,
  setPhoneGrant,
  submitDeviceResult,
} from "@rakazo/adapters";
import { ClientError } from "@rakazo/core";
import { accountPreferencesChangesScope } from "@rakazo/db";
import type { RouterContext } from "./context.js";

/** A paired phone proves itself with its credential, under the sign-in that paired it. */
export function devicesRoutes(ctx: RouterContext) {
  const { deps, authed } = ctx;
  const phone = (context: { actor: { userId: string }; sessionId?: string }, token: string) =>
    pairedPhone(deps.prisma, token, {
      userId: context.actor.userId,
      sessionId: context.sessionId,
    });
  return {
    devices: {
      setPhoneAlias: authed.devices.setPhoneAlias.handler(async ({ context, input }) => {
        if (!deps.userDevices || !context.sessionId)
          throw new ClientError("FORBIDDEN", "Phone settings are unavailable.");
        const { userId } = context.actor;
        await setPhoneAlias(deps.prisma, { userId, sessionId: context.sessionId }, input);
        await deps.events.publishSpaceChange?.(
          accountPreferencesChangesScope(userId),
          "preferences",
        );
        return { ok: true as const };
      }),
      phone: authed.devices.phone.handler(async ({ context, input }) =>
        phoneState(deps.prisma, await phone(context, input.deviceToken)),
      ),
      reportCapability: authed.devices.reportCapability.handler(async ({ context, input }) => ({
        accepted: await reportPhoneCapability(
          deps.prisma,
          await phone(context, input.deviceToken),
          input,
        ),
      })),
      grant: authed.devices.grant.handler(async ({ context, input }) =>
        setPhoneGrant(deps, await phone(context, input.deviceToken), input.action, input.granted),
      ),
      claim: authed.devices.claim.handler(async ({ context, input }) => {
        const paired = await phone(context, input.deviceToken);
        return { work: paired ? await claimDeviceWork(deps.prisma, paired) : [] };
      }),
      result: authed.devices.result.handler(async ({ context, input }) => {
        const paired = await phone(context, input.deviceToken);
        return {
          accepted: paired
            ? await submitDeviceResult(
                deps,
                paired,
                input.invocationId,
                input.result,
                input.appUsageAccess,
              )
            : false,
        };
      }),
    },
  };
}
