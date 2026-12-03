import type { SignupSurvey } from "@rakazo/contracts";
import type { SignupSurveyTeamSize } from "@rakazo/contracts/signup-survey";
import {
  SIGNUP_SURVEY_TEAM_SIZE_CHOICES,
  signupSurveyAnswers,
  signupSurveyAsksTeamSize,
} from "@rakazo/contracts/signup-survey";
import type { Result, Sources } from "../../app.contract.d.ts";
import { reply, rethrowBake, rpc } from "../api/client.ts";

const USES: { key: NonNullable<SignupSurvey["use"]>; title: string }[] = [
  { key: "personal", title: "Personal" },
  { key: "work", title: "Work" },
  { key: "both", title: "Both" },
];

const TEAM_SIZES = SIGNUP_SURVEY_TEAM_SIZE_CHOICES.map(({ key, label }) => ({ key, title: label }));

const pick = <Key extends string>(choices: { key: Key }[], key: string): Key | undefined =>
  choices.find((choice) => choice.key === key)?.key;

export const onboardingSources: Pick<
  Sources,
  "welcome" | "surveyChoices" | "saveSignupSurvey" | "makeFirstBot"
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
  makeFirstBot: async (_args, store) => {
    let id = "";
    const { error } = await reply(async () => {
      id = (await rpc(store, "onboarding/firstBot", {})).botId ?? "";
    });
    return { error, id };
  },
};
