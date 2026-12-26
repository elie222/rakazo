import { t } from "@lingui/core/macro";
import { SIGNUP_SURVEY_USES } from "@rakazo/contracts";

export function signupUseChoices() {
  const labels = { personal: t`Personal`, work: t`Work`, both: t`Both` };
  return SIGNUP_SURVEY_USES.map((key) => ({ key, label: labels[key] }));
}
