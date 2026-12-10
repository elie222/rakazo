import type { INVITED_TRIAL_WEEKS as InvitedTrialWeeks } from "@rakazo/contracts";
import { INVITE_AVATAR_COLORS } from "@rakazo/core/avatar-art";
import type { Result, Sources } from "../../app.contract.d.ts";
import { rethrowBake, rpc } from "../api/client.ts";
import { botAvatar } from "../bots/avatar.ts";

// Exact bundles only types from @rakazo/contracts; typing the literal against it keeps them in step.
const INVITED_TRIAL_WEEKS: typeof InvitedTrialWeeks = 2;

const NONE: Result<"referral"> = { url: "", weeks: INVITED_TRIAL_WEEKS, earned: "", faces: [] };

export function referralRewardLabel(rewards: number): string {
  if (rewards === 0) return "";
  return rewards === 1 ? "1 free month earned" : `${rewards} free months earned`;
}

export const referralSources: Pick<Sources, "referral"> = {
  // The Space's invite link, when the deployment bills, referrals are on and the account can invite.
  // Each Space can belong to its own organization, with its own link.
  referral: async ([signedIn, spaceId], store) => {
    if (!signedIn || !spaceId) return NONE;
    try {
      const { referral } = await rpc(store, "billing/status", {}, { space: spaceId });
      if (!referral) return NONE;
      return {
        url: referral.url,
        weeks: INVITED_TRIAL_WEEKS,
        earned: referralRewardLabel(referral.rewards),
        faces: INVITE_AVATAR_COLORS.map((color, index) => botAvatar(`invite-${index}`, color)),
      };
    } catch (error) {
      rethrowBake(error);
      console.warn("Could not read the referral link.", error);
      return NONE;
    }
  },
};
