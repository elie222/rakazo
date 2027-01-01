import * as z from "zod";

export const SIGNUP_SURVEY_USES = ["personal", "work", "both"] as const;
export const SIGNUP_SURVEY_TEAM_SIZES = ["1", "2-10", "11-50", "51-200", "201+"] as const;
export const SIGNUP_SURVEY_SOURCES = [
  "search",
  "ai",
  "x",
  "youtube",
  "instagram",
  "tiktok",
  "facebook",
  "reddit",
  "github",
  "app-store",
  "friend",
  "other",
] as const;
export const SIGNUP_SURVEY_REASON_MAX = 2000;
export const SIGNUP_SURVEY_SOURCE_MAX = 500;

/** Team sizes as shown: en dashes for ranges, and the open-ended bucket as "200+". */
function signupSurveyTeamSizeLabel(size: (typeof SIGNUP_SURVEY_TEAM_SIZES)[number]): string {
  return size === "201+" ? "200+" : size.replace("-", "–");
}

/** Every answer is optional; an empty survey records that the user skipped it. */
export const SignupSurveySchema = z.object({
  reason: z.string().trim().max(SIGNUP_SURVEY_REASON_MAX).optional(),
  use: z.enum(SIGNUP_SURVEY_USES).optional(),
  /** Only kept when the survey asks it; see signupSurveyAsksTeamSize. */
  teamSize: z.enum(SIGNUP_SURVEY_TEAM_SIZES).optional(),
  source: z.string().trim().max(SIGNUP_SURVEY_SOURCE_MAX).optional(),
});
export type SignupSurvey = z.infer<typeof SignupSurveySchema>;

export function signupSurveyAsksTeamSize(use: SignupSurvey["use"]): boolean {
  return use === "work" || use === "both";
}

const SIGNUP_WALKTHROUGH_STEPS = [
  "team",
  "routines",
  "models",
  "use",
  "team-size",
  "source",
  "reason",
] as const;

export type SignupWalkthroughStep = (typeof SIGNUP_WALKTHROUGH_STEPS)[number];

/** Ordered steps for the walkthrough; omits team-size unless work/both is chosen. */
function signupWalkthroughSteps(use: SignupSurvey["use"]): SignupWalkthroughStep[] {
  return SIGNUP_WALKTHROUGH_STEPS.filter(
    (step) => step !== "team-size" || signupSurveyAsksTeamSize(use),
  );
}

/** Resolves a URL step param onto the active walkthrough steps without stranding team-size. */
export function resolveSignupWalkthroughStep(
  raw: string | null | undefined,
  use: SignupSurvey["use"],
): SignupWalkthroughStep {
  if (!raw || !(SIGNUP_WALKTHROUGH_STEPS as readonly string[]).includes(raw)) return "team";
  if (raw === "team-size" && !signupSurveyAsksTeamSize(use)) return "use";
  return raw as SignupWalkthroughStep;
}

export function signupWalkthrough(raw: string | null | undefined, use: SignupSurvey["use"]) {
  const steps = signupWalkthroughSteps(use);
  const currentStep = resolveSignupWalkthroughStep(raw, use);
  const index = steps.indexOf(currentStep);
  return {
    currentStep,
    isIntro: currentStep === "team" || currentStep === "routines" || currentStep === "models",
    prevStep: steps[index - 1],
    nextStep: steps[index + 1],
  };
}

export type SignupSurveyTeamSize = (typeof SIGNUP_SURVEY_TEAM_SIZES)[number];
export type SignupSurveySource = (typeof SIGNUP_SURVEY_SOURCES)[number];

export const SIGNUP_SURVEY_TEAM_SIZE_CHOICES = SIGNUP_SURVEY_TEAM_SIZES.map((key) => ({
  key,
  label: signupSurveyTeamSizeLabel(key),
}));

/** Resolves a preset source choice and optional custom "Other" text into the stored source string. */
export function signupSurveySourceValue(
  choice: SignupSurveySource | undefined,
  customSource: string,
): string {
  if (!choice) return "";
  if (choice === "other") return customSource.trim() || "other";
  return choice;
}

const EMAIL_TOKEN = /^[\p{L}\p{N}._%+-]+@(?:[\p{L}\p{N}-]+\.)+\p{L}{2,}$/u;
const NON_EMAIL_RUN = /([^\p{L}\p{N}._%+@-]+)/u;

function redactEmailPart(part: string): string {
  if (!part.includes("@")) return part;
  let end = part.length;
  while (end > 0 && part[end - 1] === ".") end -= 1;
  const core = part.slice(0, end);
  return EMAIL_TOKEN.test(core) ? `[redacted-email]${part.slice(end)}` : part;
}

function sanitizeSurveyAnalyticsText(
  value: string | null | undefined,
  maxLength: number,
): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  return trimmed.split(NON_EMAIL_RUN).map(redactEmailPart).join("").slice(0, maxLength);
}

/** Redacts email addresses from free-text signup survey answers before analytics export. */
export function signupSurveyAnalyticsText(answers: {
  reason?: string | null;
  source?: string | null;
}): { reason?: string; surveySource?: string } {
  const reason = sanitizeSurveyAnalyticsText(answers.reason, SIGNUP_SURVEY_REASON_MAX);
  const surveySource = sanitizeSurveyAnalyticsText(answers.source, SIGNUP_SURVEY_SOURCE_MAX);
  return {
    ...(reason ? { reason } : {}),
    ...(surveySource ? { surveySource } : {}),
  };
}

/** Redacted signup survey text mapped to analytics person properties, or undefined when blank. */
export function signupSurveyPersonProperties(answers: {
  reason?: string | null;
  source?: string | null;
}): { signupSurveyReason?: string; signupSurveySource?: string } | undefined {
  const text = signupSurveyAnalyticsText(answers);
  if (!text.reason && !text.surveySource) return undefined;
  return {
    ...(text.reason ? { signupSurveyReason: text.reason } : {}),
    ...(text.surveySource ? { signupSurveySource: text.surveySource } : {}),
  };
}

/** Trimmed answers with blanks left out; team size only counts when it was asked. */
export function signupSurveyAnswers(form: {
  reason: string;
  use?: SignupSurvey["use"];
  teamSize?: SignupSurveyTeamSize;
  source: string;
}): SignupSurvey {
  const reason = form.reason.trim();
  const source = form.source.trim();
  return {
    ...(reason ? { reason } : {}),
    ...(form.use ? { use: form.use } : {}),
    ...(signupSurveyAsksTeamSize(form.use) && form.teamSize ? { teamSize: form.teamSize } : {}),
    ...(source ? { source } : {}),
  };
}
