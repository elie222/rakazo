import {
  claimDeviceWork,
  pairedPhone,
  phoneState,
  reportPhoneCapability,
  setPhoneGrant,
  submitDeviceResult,
} from "@rakazo/adapters";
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
        setPhoneGrant(
          deps.prisma,
          await phone(context, input.deviceToken),
          input.action,
          input.granted,
        ),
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
