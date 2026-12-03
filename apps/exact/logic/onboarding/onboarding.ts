import type { SignupSurveyTeamSize } from "@rakazo/contracts/signup-survey";
import {
  SIGNUP_SURVEY_TEAM_SIZE_CHOICES,
  SIGNUP_SURVEY_USES,
  signupSurveyAnswers,
  signupSurveyAsksTeamSize,
} from "@rakazo/contracts/signup-survey";
import type { Result, Sources } from "../../app.contract.d.ts";
import { reply, rethrowBake, rpc } from "../api/client.ts";

const USE_TITLES: Record<(typeof SIGNUP_SURVEY_USES)[number], string> = {
  personal: "Personal",
  work: "Work",
  both: "Both",
};
const USES = SIGNUP_SURVEY_USES.map((key) => ({ key, title: USE_TITLES[key] }));

const TEAM_SIZES = SIGNUP_SURVEY_TEAM_SIZE_CHOICES.map(({ key, label }) => ({ key, title: label }));

const pick = <Key extends string>(choices: { key: Key }[], key: string): Key | undefined =>
  choices.find((choice) => choice.key === key)?.key;

export const onboardingSources: Pick<
  Sources,
  "welcome" | "surveyChoices" | "saveSignupSurvey" | "makeFirstBot" | "fundFirstModel"
> = {
  // What a new account is still asked before it starts: the signup survey, then a model to run.
  welcome: async ([signedIn], store) => {
    const none: Result<"welcome"> = { loaded: false, survey: false, model: false };
    if (!signedIn) return none;
    try {
      const me = await rpc(store, "me", {}, { space: null });
      return { loaded: true, survey: me.needsSignupSurvey === true, model: me.needsModel === true };
    } catch (error) {
      rethrowBake(error);
      return none;
    }
  },

  fundFirstModel: async ([spaceId, afterCheckout], store) => {
    let funded = false;
    const { error } = await reply(async () => {
      const options = { space: spaceId };
      if (!afterCheckout)
        await rpc(store, "billing/selectFunding", { funding: "credits" }, options);
      const status = await rpc(
        store,
        afterCheckout ? "billing/refresh" : "billing/status",
        undefined,
        options,
      );
      funded = status.funding === "credits" && (status.balanceUsd ?? 0) > 0;
    });
    return { spaceId, funded, error };
  },

  surveyChoices: () => ({
    uses: USES,
    teamSizes: TEAM_SIZES,
    teamFor: USES.filter(({ key }) => signupSurveyAsksTeamSize(key)).map(({ key }) => key),
  }),

  saveSignupSurvey: ([use, teamSize, source, reason], store) =>
    reply(async () => {
      await rpc(
        store,
        "onboarding/signupSurvey",
        signupSurveyAnswers({
          use: pick(USES, use),
          teamSize: pick<SignupSurveyTeamSize>(TEAM_SIZES, teamSize),
          source,
          reason,
        }),
      );
    }),

  // The server makes and greets the first bot only in a Space that never held a chat.
  makeFirstBot: async ([spaceId], store) => {
    let id = "";
    const { error } = await reply(async () => {
      id = (await rpc(store, "onboarding/firstBot", {}, { space: spaceId })).botId ?? "";
    });
    return { error, id };
  },
};
